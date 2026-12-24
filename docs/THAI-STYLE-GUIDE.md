# Thai localization guide

Use this guide when editing Thai copy by hand or with an AI assistant. [Issue #1](https://github.com/Shiftified/flow-slate/issues/1) tracks the review. See the [Thai README](../README.th.md) for examples.

## What to preserve

- Keep wording reviewed by a native Thai speaker when editing unrelated text. If a feature changes, revise only the affected passages and flag any change in meaning for review.
- In instructions, quote visible controls exactly as shipped in the version being described. For the current UI, check [the Thai strings](../src/web/i18n/th.ts). A label and a word used in prose can differ.
- Preserve filenames, paths, placeholders, version numbers and Markdown. Check the Japanese source and English counterpart for technical meaning. Ask about discrepancies instead of silently changing the behavior described.

## Reviewed terminology

Use these spellings in Thai copy. The native review in [PR #10](https://github.com/Shiftified/flow-slate/pull/10) settles the differences between [PR #2](https://github.com/Shiftified/flow-slate/pull/2) and [PR #5](https://github.com/Shiftified/flow-slate/pull/5).

| Preferred term       | Where to use it                | Review notes                                     |
| -------------------- | ------------------------------ | ------------------------------------------------ |
| Flow                 | Power Automate docs and UI     | Familiar to Thai Power Automate users.           |
| Action               | Power Automate docs and UI     | The reviewer preferred the English term.         |
| Prompt               | AI chat instructions and UI    | Use consistently in place of พรอมป์ต์.           |
| Release Notes        | Document titles and links      | Retain the wording from the first README review. |
| Third-party Software | Document titles and links      | Retain the wording from the first README review. |

Apply these terms to new and revised copy. Keep exact labels when quoting an existing control. For example, v1.1.0 uses **ใส่ในพรอมป์ต์เสมอ** even though the surrounding text uses **Prompt**. Check the target version before changing quoted text.

For future terminology decisions, record the context, the reviewer’s reason if given, and a link to the review.

## Keep the technical meaning

- **Manual sharing.** As clarified in [the README review](https://github.com/Shiftified/flow-slate/pull/2#discussion_r4998079854), FlowSlate does not automatically send flow data to an AI chat. Avoid implying that FlowSlate displays a permission prompt or guarantees what other software does.
- **v1.1.0 attachments.** In Auto mode the threshold is the entire inline prompt exceeding 16,000 characters. FlowSlate downloads a local `.txt` file containing the JSON. The user attaches it to the chat. Copying the same prompt again avoids a duplicate download. The user can download the file again explicitly.
- **Missing attachment.** The prompt asks the AI to request the missing file. Avoid promising that every AI will comply.

## Reviewing a release

Start from the latest upstream `main`. Check the version heading in [the release notes](RELEASE-NOTES.md) before editing and again before submitting. If it has changed, keep the draft and discuss the target version in the issue. Never replace newer notes with an older draft.

For a Thai-only release notes PR, change only the text between `## ภาษาไทย` and `## English`. Put terminology suggestions in the PR description. After merge, the maintainer checks the matching published release and updates only its Thai section if needed. Keep the tag, assets and other languages intact.
