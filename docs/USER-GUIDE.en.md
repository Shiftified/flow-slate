# FlowSlate User Guide

[日本語](USER-GUIDE.md) · [ภาษาไทย](USER-GUIDE.th.md) · **English** · [README](../README.en.md)

FlowSlate focuses on **editing existing Power Automate flows**. Keep using Power Automate itself to create new flows and run live tests.

## Editing your first flow

1. **Launch and sign in**
   Open `Start FlowSlate.cmd` inside the extracted ZIP folder (the first launch takes a moment to prepare local tools). When the browser opens, sign in with your company account. Your organization is detected automatically.
2. **Open a flow**
   Pick an environment and open the flow you want to update.
3. **Work with your AI chat (or edit directly)**
   Describe the change in plain language, copy the prompt, and paste it into your company-approved AI chat. When a flow is long, FlowSlate also downloads a `.txt` definition file to attach in the chat. You can also edit the JSON directly in the editor.
4. **Review and apply**
   Paste the AI reply back to inspect every change and any connection impact. Apply it and compare the overall structure in **Flow diagram**. One click of **Undo** reverts the entire patch.
5. **Upload and test**
   Upload your changes to Power Automate, then run a real test in Power Automate Designer.

### Visual overview

![Editor screen with inline JSON diff](img/editor-en.png)

![Compare flow diagram before and after changes](img/diagram-en.png)

## Good to know

- **No autosave**: Closing the tab discards unsaved edits. Use **Save JSON** if you need to pause midway.
- **Automatic backups before upload**: Every upload first saves the previous flow definition inside `.local/backups`.
- **Check before pasting to AI**: Each copied prompt includes your request, editing rules for the AI, and the open flow definition. Free or personal AI chats may use submitted text for model training. Use your company-approved AI chat and follow your company guidelines so you do not enter internal information into external AI services.
- **Why some flows can’t be uploaded**: Flows you don’t have permission to edit, or flows with unpublished drafts in Power Automate, stay local-edit only for safety. Publish any pending draft in Power Automate first, then reopen the flow.

## When you’re done

Closing the browser tab does not stop the local app. Choose **Exit FlowSlate** from the top-right account menu when finished.

## If you get stuck

| Issue                  | What to do                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------ |
| First launch stopped   | Check your network connection and run `Start FlowSlate.cmd` again.                               |
| Already running        | Switch back to the existing console window and browser tab.                                      |
| Need to switch orgs    | Delete or move `.local/settings.json`, then relaunch FlowSlate.                                  |
| Changed somewhere else | Someone else (or another tab) updated the flow first. Use **Save JSON**, then reload to compare. |
