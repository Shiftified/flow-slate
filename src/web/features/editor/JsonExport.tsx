import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { flowFileStem } from '../../../core/prompt.js';
import type { EditorController } from './controller.js';
import { EditorTool } from './EditorTool.js';
import './json-export.css';

export function downloadTextFile(
  filename: string,
  text: string,
  type = 'text/plain;charset=utf-8',
) {
  const href = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

export function JsonExport({ controller }: { controller: EditorController | null }) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const preview = useRef<HTMLTextAreaElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const opening = useRef(0);
  const [text, setText] = useState('');
  const [status, setStatus] = useState<'copied' | 'manual'>();
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const closeBackdrop = (event: MouseEvent) => {
      if (event.target !== element || event.detail === 0) return;
      const rect = element.getBoundingClientRect();
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      )
        element.close();
    };
    element.addEventListener('click', closeBackdrop);
    return () => element.removeEventListener('click', closeBackdrop);
  }, []);
  const filename = `FlowSlate-${flowFileStem(controller?.document.name ?? '')}.json`;

  function open() {
    if (!controller) return;
    opening.current += 1;
    returnFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setText(controller.modified.getValue());
    setStatus(undefined);
    dialog.current?.showModal();
  }

  async function copy() {
    const request = opening.current;
    let result: 'copied' | 'manual' = 'copied';
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      result = 'manual';
    }
    if (request !== opening.current || !dialog.current?.open) return;
    setStatus(result);
    if (result === 'manual') {
      preview.current?.focus();
      preview.current?.select();
    }
  }

  return (
    <div className="editor-json-export">
      <EditorTool
        glyph="download"
        label={t('editor.export')}
        showLabel={Boolean(controller?.needsReload)}
        disabled={!controller}
        onClick={() => {
          if (controller)
            downloadTextFile(
              filename,
              controller.modified.getValue(),
              'application/json;charset=utf-8',
            );
        }}
      />
      <EditorTool
        glyph="chevronDown"
        className="editor-export-preview"
        label={t('editor.exportPreview')}
        aria-haspopup="dialog"
        disabled={!controller}
        onClick={(event) => {
          event.currentTarget.focus();
          open();
        }}
      />
      <dialog
        className="editor-export-dialog"
        ref={dialog}
        aria-label={t('editor.exportPreview')}
        onKeyDownCapture={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing && dialog.current?.open) {
            event.preventDefault();
            event.stopPropagation();
            dialog.current.close();
          }
        }}
        onClose={() => {
          if (!dialog.current?.open) {
            setText('');
            const target = returnFocus.current;
            returnFocus.current = null;
            if (target?.isConnected) target.focus();
          }
        }}
      >
        <header>
          <h2 title={filename}>{filename}</h2>
          <EditorTool glyph="copy" label={t('editor.exportCopy')} onClick={() => void copy()} />
          <EditorTool
            glyph="download"
            label={t('editor.export')}
            onClick={() => downloadTextFile(filename, text, 'application/json;charset=utf-8')}
          />
          <EditorTool
            glyph="dismiss"
            label={t('settings.close')}
            onClick={() => dialog.current?.close()}
          />
        </header>
        <textarea
          ref={preview}
          wrap="off"
          readOnly
          value={text}
          aria-label={t('editor.modified')}
        />
        <div role="status">
          {status === 'copied' && t('editor.exportCopied')}
          {status === 'manual' && t('editor.exportCopyManual')}
        </div>
      </dialog>
    </div>
  );
}
