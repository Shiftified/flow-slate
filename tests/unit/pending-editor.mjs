import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorController } from '../../.cache/node/web/features/editor/controller.js';

function model(text) {
  let version = 1;
  let changed;
  return {
    getVersionId: () => version,
    getAlternativeVersionId: () => version,
    getValue: () => text,
    setValue(value) {
      text = value;
      version++;
      changed?.({});
    },
    onDidChangeContent(listener) {
      changed = listener;
      return { dispose() {} };
    },
  };
}

export function pendingEditorTests(provider, next, setup) {
  for (const action of ['import', 'rebase']) {
    for (const outcome of ['landed', 'unchanged', 'rejected']) {
      for (const dirty of [false, true]) {
        test(`${provider} ${action} checks another tab's ${outcome} save with a ${dirty ? 'dirty' : 'clean'} editor`, async (t) => {
          const { document, reloadLive, reconcile, recover } = await setup(t, outcome);
          const original = model(document.text);
          const modified = model(document.text);
          let checked;
          const editor = new EditorController(
            document,
            original,
            modified,
            {
              reloadLive,
              reconcile(session, text, acknowledge) {
                checked = text;
                return reconcile(session, text, acknowledge);
              },
            },
            () => {},
          );
          const draft = JSON.stringify({ ...JSON.parse(document.text), contentVersion: 'draft' });
          if (dirty) modified.setValue(draft);
          if (action === 'import') await editor.importDefinition(next, () => false);
          else await editor.rebaseWithAi({ language: 'en' });
          assert.equal(editor.error, 'UPLOAD_PENDING');
          assert.equal(editor.uploadState, 'unknown');
          const pending = editor.document.pendingText;
          recover();
          await editor.reconcile(outcome === 'unchanged' ? true : undefined);
          assert.equal(checked, pending);
          assert.equal(editor.error, '');
          const landed = outcome === 'landed';
          assert.equal(editor.uploadState, landed ? (dirty ? 'conflict' : 'idle') : 'unchanged');
          assert.equal(editor.rejection, null);
          assert.deepEqual(
            JSON.parse(original.getValue()),
            JSON.parse(landed ? next : document.text),
          );
          assert.equal(modified.getValue(), dirty ? draft : original.getValue());
          assert.equal(editor.hasTextChanges, dirty);
          assert.equal((await reloadLive()).pendingText, null);
        });
      }
    }
  }
  for (const outcome of ['landed', 'unchanged']) {
    test(`${provider} keeps a clean editor clean when the live base moved before another tab's ${outcome} pending save`, async (t) => {
      const { document, reloadLive, reconcile, recover } = await setup(t, outcome);
      const stale = JSON.stringify({ ...JSON.parse(document.text), contentVersion: '0' }, null, 2);
      const original = model(stale);
      const modified = model(stale);
      let checked;
      const editor = new EditorController(
        { ...document, text: stale },
        original,
        modified,
        {
          reloadLive,
          reconcile(session, text, acknowledge) {
            checked = text;
            return reconcile(session, text, acknowledge);
          },
        },
        () => {},
      );
      await editor.importDefinition(next, () => false);
      assert.equal(editor.error, 'UPLOAD_PENDING');
      assert.equal(editor.hasTextChanges, false);
      const pending = editor.document.pendingText;
      recover();
      await editor.reconcile(outcome === 'unchanged' ? true : undefined);
      assert.equal(checked, pending);
      assert.equal(editor.uploadState, outcome === 'landed' ? 'idle' : 'unchanged');
      assert.equal(editor.hasTextChanges, false);
      assert.equal(modified.getValue(), original.getValue());
      assert.deepEqual(
        JSON.parse(original.getValue()),
        JSON.parse(outcome === 'landed' ? next : document.text),
      );
    });
  }
}
