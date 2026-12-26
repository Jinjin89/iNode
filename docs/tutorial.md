# iNode in one page

Everything you build in iNode is a **node**: named inputs, one job, named outputs. Connect nodes into a **workflow**; save it to use it as a node.

## Three words
- A **node** is like a recipe. It says what goes in and what comes out.
- A **run** is cooking the recipe once. iNode keeps what went in and came out of every step, so you can look afterwards.
- A **trigger** is like an alarm clock. It says, “When this happens, run that.”

A **step** is one use of a node in a workflow. Optional step inputs can stay empty. Workflow inputs need a value or a default.

A **box** is a slot on a step that holds another node for that step to call; a node in a box never runs by itself. `agent` holds a model and tools; the model calls them without asking you until it answers.

A **plugin** is a folder of more nodes.
```text
┌─ upper ───────┐  step name
│ text.upper    │  node used
● text [ hi ]   │  input: type or
│               │  connect to dot
│        text ● │  output: drag
└───────────────┘  to an input
```

## Try it
Press Ctrl/⌘+B to hide or show **Nodes**, `/` to find a node and `?` for all shortcuts. Double-click a step's name to rename it. Select steps and click **Make a node** to reuse them together.

**1. Start a project.**
- Copy `examples/` to your own folder.
- Go into that folder.
- Run `inode start`.
- Open the whole printed address, including the part after `#`.

Canvas opens an empty new workflow.

**2. Run one node.**
- In **Nodes** on the left, click `text.upper` to add a step.
- Select the step to open the editor on the right. Choose **Expand on canvas** if you prefer to edit the card.
- Type `hi` into `text` and press **Run to here**.

You'll see `HI` under **Returned** without leaving the canvas.

**3. Connect steps.**
- Add `text.join` and choose **Expand on canvas**.
- In `parts`, click **Add item** twice.
- Type `Hello` in the first row.
- Drag a line from the first step's `text` output to the second row's dot.
- Add a second `text.upper` (press `/` to search for it).
- Connect `text.join`'s output to the last step's `text` input.
- Press **Run** to run the whole workflow on the canvas.
- The last step’s result appears under **Returned**. Choose **Open full run** anytime for the read-only record.

The last step returns `HELLO HI`.

**4. Make your own node.**
- Select the first step in the editor.
- In the editor, choose **Ask for this when run** beside `text`. The value you typed, `hi`, becomes the default.
- Select **Inputs** and click **Clear** beside **Default** so `map` can supply a different word each time.
- Select the last step. In the editor, choose **Give this back** beside its `text` output.
- Press **Save**, name the workflow `welcome` and press **Save** again.

Find `welcome` under **Your workflows**. As a workflow grows, you can group its ports on extra **Inputs** and **Outputs** cards anywhere on the canvas.

**5. Do it many times.**
`map` needs to know what to do for each item, so you give it a node in its box.
- Press **New**.
- Add `map`.
- In the `do` box, choose `welcome`.
- In `over`, click **Add item**.
- Type `hi`.
- Add a second item.
- Type `yo`.
- Choose **Give this back** on `result`.
- **Save** as `many_welcomes`.
- Press **Run**.

The result has two greetings, one per word.
- Select `map`. In its results, click **Call 1** to open the recorded run at the first call.

**6. Pass on part of a result.**
You can give back just one item instead of the whole list.
- Click **Back to editing** and select `map`.
- Under **Returned**, open `result` and choose **Use this** beside the first item.
- Click the dot beside `result` on the Outputs card.
- Press **Run**.

The workflow now gives back only the first greeting.

**7. Run without you.**
- Open **When**.
- Choose `schedule.every`.
- Set `interval` to `5` (seconds).
- Choose `welcome`.
- Set `text` to `hi`.
- Click **Add trigger**.
- Switch the new row on.
- Open **Runs** to see the runs it starts.
- Return to **When**.
- Switch the trigger off again.

**8. Get more nodes.**
- Search **Nodes** or **Plugins** for a starter like `openai` and click **Add**.
- For an unlisted source, click **+ Add plugin** in **Plugins**, enter the folder or URL and click **Inspect**.
- Review what the plugin can access, then confirm with **Install plugin**.
- At a secret input, choose **+ New secret…** to store a value in place, or run `inode secret set <name>`.

The plugin’s nodes appear in **Nodes**. You can also turn a program that reads and prints JSON into a node. For file inputs, enter a path. Use `file.save` to copy a returned file.

## The same from the command line
```sh
# List the available nodes.
inode nodes
# See a node's inputs and outputs.
inode show text.upper
inode fits agent model  # What fits the model box?
# Check the workflow saved above.
inode check welcome
# Run it once, or only up to one step.
inode run welcome text=cat
inode run welcome --to join text=cat
# Extract steps into a reusable node (saves greet.flow and prints the updated workflow referencing greet).
inode extract welcome --steps upper,join --save greet
# Call it once per word.
inode run map 'over=[hi, yo]' do=welcome
# Add a trigger, initially off.
inode trigger add schedule.every interval=5 run=welcome text=hi
# List triggers and their states.
inode trigger list
# List past runs and their ids.
inode runs
# Use an id from the list above.
inode runs show <id>
# Stop the background backend.
inode stop
```

## The two file forms
A `.flow` filename names its workflow node. References select outputs (`=upper.text`) or inputs (`=inputs.text`), inside lists and objects too. Dots select fields or items (`.0` is first); `==` writes a literal `=`.
```yaml
# shout.flow
inputs: {text: text}
steps:
  upper: {use: text.upper, in: {text: =inputs.text}}
outputs: {text: =upper.text}
```

A `.node` file turns a program into a node. Here `wc -w` counts words in `text`, returning `count`. Without `stdin`/`stdout`, programs read all inputs as one JSON object and print all outputs as one. `inode skill` prints the full guide to both forms.
```yaml
# nodes/word_count.node
doc: Count words.
inputs: {text: text}
outputs: {count: number}
run: {args: [wc, -w], stdin: =inputs.text, stdout: count}
```

## When something goes wrong
The checker reports structural mistakes before anything runs, naming the step, input and what to change. A node can still fail while running; the run selects the failed step and shows its message.
