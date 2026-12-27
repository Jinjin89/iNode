package inode

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"reflect"
)

type operation struct {
	call                    any
	write, early, noCatalog bool
}

var Operations = map[string]operation{
	"help": {call: func() Values {
		labels := []string{}
		for _, adapter := range Adapters {
			labels = append(labels, adapter.Label)
		}
		return Values{"tutorial": Help(), "sources": labels}
	}, early: true},
	"nodes":           {call: (*Project).Nodes},
	"show":            {call: (*Project).Describe},
	"check":           {call: (*Project).Check},
	"fits":            {call: (*Project).Fits},
	"workflow remove": {call: (*backend).removeWorkflow, write: true},
	"save":            {call: (*Project).Save, write: true},
	"run":             {call: (*backend).runNode},
	"runs":            {call: (*backend).listRuns, noCatalog: true},
	"runs show":       {call: (*backend).showRun, noCatalog: true},
	"runs remove":     {call: (*backend).removeRuns, noCatalog: true},
	"runs again":      {call: (*backend).again},
	"runs from":       {call: (*backend).from},
	"run part":        {call: (*backend).runPart},
	"extract":         {call: (*Project).Extract},
	"runs stop":       {call: (*backend).stopRun, noCatalog: true},
	"runs follow":     {call: (*backend).followRun, noCatalog: true},
	"add":             {call: (*Project).Add, write: true},
	"remove":          {call: (*Project).Remove, write: true},
	"plugins":         {call: (*backend).plugins, early: true},
	"plugins inspect": {call: (*Project).InspectPlugin},
	"search":          {call: (*backend).search, early: true},
	"watch":           {call: (*backend).watch},
	"secret create": {call: func(b *backend, p *Project, name, value string) error {
		return b.secretChanged(name, p.CreateSecret(name, value))
	}, write: true, noCatalog: true},
	"secret set": {call: func(b *backend, p *Project, name, value string) error {
		return b.secretChanged(name, p.SetSecret(name, value))
	}, write: true, noCatalog: true},
	"secret list": {call: (*Project).SecretNames, noCatalog: true},
	"secret remove": {call: func(b *backend, p *Project, name string) error {
		return b.secretChanged(name, p.RemoveSecret(name))
	}, write: true, noCatalog: true},
	"stop":           {call: (*backend).stop, early: true},
	"trigger save":   {call: (*backend).saveTrigger, write: true},
	"trigger add":    {call: (*backend).addTrigger, write: true},
	"trigger list":   {call: (*backend).triggerList, noCatalog: true},
	"trigger on":     {call: func(b *backend, p *Project, name string) error { return b.setTrigger(p, name, true) }},
	"trigger off":    {call: func(b *backend, p *Project, name string) error { return b.setTrigger(p, name, false) }, noCatalog: true},
	"trigger clear":  {call: (*backend).clearTrigger, noCatalog: true},
	"trigger remove": {call: (*backend).removeTrigger, write: true, noCatalog: true},
}

type parameters struct {
	ctx     context.Context
	project *Project
	backend *backend
	send    func(any) error
}

func (p parameters) value(t reflect.Type) reflect.Value {
	switch t {
	case reflect.TypeFor[context.Context]():
		return reflect.ValueOf(&p.ctx).Elem()
	case reflect.TypeFor[*Project]():
		return reflect.ValueOf(p.project)
	case reflect.TypeFor[*backend]():
		return reflect.ValueOf(p.backend)
	case reflect.TypeFor[func(any) error]():
		return reflect.ValueOf(p.send)
	case reflect.TypeFor[io.Writer]():
		return reflect.ValueOf(streamWriter{p.send})
	}
	return reflect.Value{}
}

func OperationArgs(name string) (int, bool) {
	fn, exists := Operations[name]
	if !exists {
		return 0, false
	}
	t := reflect.TypeOf(fn.call)
	n := 0
	for i := range t.NumIn() {
		if !(parameters{}).value(t.In(i)).IsValid() {
			n++
		}
	}
	return n, true
}

func (p parameters) invoke(name string, args []json.RawMessage) error {
	n, exists := OperationArgs(name)
	if !exists {
		return fmt.Errorf("unknown operation %q", name)
	}
	if len(args) != n {
		return fmt.Errorf("%s needs %d arguments", name, n)
	}
	op := Operations[name]
	// Keep the catalog snapshot valid until a run or listener is registered.
	admitting := name == "run" || name == "run part" || name == "runs again" || name == "runs from" || name == "trigger on"
	if admitting {
		p.backend.catalog.RLock()
		defer p.backend.catalog.RUnlock()
	} else if op.write {
		p.backend.catalog.Lock()
		defer p.backend.catalog.Unlock()
	}
	fn := reflect.ValueOf(op.call)
	values := make([]reflect.Value, fn.Type().NumIn())
	for i := range values {
		t := fn.Type().In(i)
		if t == reflect.TypeFor[*Project]() {
			var project *Project
			var err error
			if op.noCatalog {
				project = &Project{dir: p.backend.dir, publish: p.backend.publish}
			} else if op.write || admitting {
				project, err = p.backend.openProject()
			} else {
				project, err = p.backend.project()
			}
			if err != nil {
				return err
			}
			p.project = project
		}
		value := p.value(t)
		if !value.IsValid() {
			value = reflect.New(t)
			if err := decode(args[0], value.Interface()); err != nil {
				return err
			}
			args, value = args[1:], value.Elem()
		}
		values[i] = value
	}
	results := fn.Call(values)
	for _, result := range results {
		if result.Type() == reflect.TypeFor[error]() && !result.IsNil() {
			return result.Interface().(error)
		}
	}
	for _, result := range results {
		if result.Type() != reflect.TypeFor[error]() {
			if err := p.send(result.Interface()); err != nil {
				return err
			}
		}
	}
	return nil
}

type streamWriter struct{ send func(any) error }

func (w streamWriter) Write(data []byte) (int, error) {
	if err := w.send(string(data)); err != nil {
		return 0, err
	}
	return len(data), nil
}
