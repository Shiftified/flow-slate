# Thai localization guide

Use this guide when editing Thai copy by hand or with an AI assistant. [Issue #1](https://github.com/Shiftified/flow-slate/issues/1) tracks the review. The [Thai README](../README.th.md) is an example of current usage, not a glossary of approved terms.

## What to preserve

- Keep wording reviewed by a native Thai speaker when editing unrelated text. If a feature changes, revise only the affected passages and flag any change in meaning for review.
- In instructions, quote visible controls exactly as shipped in the version being described. For the current UI, check [the Thai strings](../src/web/i18n/th.ts). A label and a word used in prose can differ.
- Preserve filenames, paths, placeholders, version numbers and Markdown. Check the Japanese source and English counterpart for technical meaning. Ask about discrepancies instead of silently changing the behavior described.

## Terms awaiting review

[PR #2](https://github.com/Shiftified/flow-slate/pull/2) and [PR #5](https://github.com/Shiftified/flow-slate/pull/5) used different terms. Both columns below are examples. Neither is a rule for all contexts. Until a decision is recorded, leave unrelated occurrences as they are.

| Context                        | Wording in PR #2     | Wording in PR #5      |
| ------------------------------ | -------------------- | --------------------- |
| Power Automate flow in prose   | Flow                 | โฟลว์                  |
| Power Automate action in prose | Action               | แอ็กชัน                 |
| Link to release notes          | Release Notes        | บันทึกการเปลี่ยนแปลง      |
| Link to third-party notices    | Third-party Software | ประกาศซอฟต์แวร์บุคคลที่สาม |

For each decision, record the preferred wording, where it applies, the reviewer’s reason if given, and a link to the review. A preference for a documentation link does not authorize renaming a UI control.

## Keep the technical meaning

- **Manual sharing.** As clarified in [the README review](https://github.com/Shiftified/flow-slate/pull/2#discussion_r4998079854), FlowSlate does not automatically send flow data to an AI chat. Avoid implying that FlowSlate displays a permission prompt or guarantees what other software does.
- **v1.1.0 attachments.** In Auto mode the threshold is the entire inline prompt exceeding 16,000 characters. FlowSlate downloads a local `.txt` file containing the JSON. The user attaches it to the chat. Copying the same prompt again avoids a duplicate download. The user can download the file again explicitly.
- **Missing attachment.** The prompt asks the AI to request the missing file. Avoid promising that every AI will comply.

## Reviewing a release

Start from the latest upstream `main`. Check the version heading in [the release notes](RELEASE-NOTES.md) before editing and again before submitting. If it has changed, keep the draft and discuss the target version in the issue. Never replace newer notes with an older draft.

For a Thai-only release notes PR, change only the text between `## ภาษาไทย` and `## English`. Put terminology suggestions in the PR description. After merge, the maintainer checks the matching published release and updates only its Thai section if needed. Keep the tag, assets and other languages intact.
