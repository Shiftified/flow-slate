import { Button } from '@fluentui/react-components';
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker } from 'react-router-dom';

import { serverInstance } from './api/lifetime.js';

// The browser releases each tab's lock on close, even when beforeunload never runs.
const tabId = crypto.randomUUID();
const workPrefix = () => `flowslate:${serverInstance()}:editing:`;
export function useProtectEdits(active: boolean) {
  useLayoutEffect(() => {
    if (!active || !navigator.locks) return;
    let release: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    void navigator.locks.request(workPrefix() + tabId, () => promise);
    return () => release();
  }, [active]);
}

export async function otherTabEditing() {
  if (!navigator.locks) return false;
  const { held = [], pending = [] } = await navigator.locks.query();
  const prefix = workPrefix();
  return [...held, ...pending].some(
    ({ name }) => name?.startsWith(prefix) && name !== prefix + tabId,
  );
}

type Work = 'writing' | 'uncertain' | 'dirty' | null;
type Guard = {
  register: (read: () => Work) => () => void;
  pending: () => Work;
  confirm: (options?: { allowNavigation?: boolean }) => Promise<boolean>;
};
const Context = createContext<Guard>({
  register: () => () => {},
  pending: () => null,
  confirm: async () => true,
});
export const useLeaveGuard = () => useContext(Context);
export function LeaveGuard({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const work = useRef<() => Work>(() => null);
  const permitted = useRef(false);
  const allowNav = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const [confirming, setConfirming] = useState(false);
  const pendingConfirm = useRef<((proceed: boolean) => void) | null>(null);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (currentLocation.pathname === nextLocation.pathname) return false;
    const state = work.current();
    return state === 'writing' || (!permitted.current && state !== null);
  });
  const dialog = useRef<HTMLDialogElement>(null);
  const open = blocker.state === 'blocked' || confirming;
  useEffect(() => {
    const element = dialog.current;
    if (blocker.state === 'blocked' && work.current() === 'writing') {
      blocker.reset();
      return;
    }
    if (open) element?.showModal();
    else element?.close();
    return () => element?.close();
  }, [blocker.state, blocker.reset, open]);
  useEffect(() => {
    const before = (event: BeforeUnloadEvent) => {
      if (work.current()) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', before);
    return () => window.removeEventListener('beforeunload', before);
  }, []);
  function keepEditing() {
    if (confirming) {
      allowNav.current = false;
      dialog.current?.close();
      setConfirming(false);
      pendingConfirm.current?.(false);
      pendingConfirm.current = null;
      const target = opener.current;
      opener.current = null;
      requestAnimationFrame(() => target?.focus());
    } else blocker.reset?.();
  }
  function discard() {
    if (confirming) {
      if (allowNav.current) permitted.current = true;
      allowNav.current = false;
      opener.current = null;
      dialog.current?.close();
      setConfirming(false);
      pendingConfirm.current?.(true);
      pendingConfirm.current = null;
    } else {
      permitted.current = true;
      dialog.current?.close();
      blocker.proceed?.();
    }
  }
  const guard = useMemo<Guard>(
    () => ({
      register: (read) => {
        work.current = read;
        permitted.current = false;
        return () => {
          if (work.current === read) {
            work.current = () => null;
            permitted.current = false;
          }
        };
      },
      pending: () => work.current(),
      confirm: (options) => {
        const state = work.current();
        if (state === 'writing') return Promise.resolve(false);
        if (!state) return Promise.resolve(true);
        if (pendingConfirm.current) return Promise.resolve(false);
        opener.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        allowNav.current = Boolean(options?.allowNavigation);
        setConfirming(true);
        return new Promise<boolean>((resolve) => {
          pendingConfirm.current = resolve;
        });
      },
    }),
    [],
  );
  return (
    <Context.Provider value={guard}>
      {children}
      <dialog
        ref={dialog}
        className="leave-dialog"
        aria-labelledby="leave-title"
        aria-describedby="leave-message"
        onCancel={(event) => {
          event.preventDefault();
          keepEditing();
        }}
      >
        <h2 id="leave-title">{t('editor.leaveTitle')}</h2>
        <p id="leave-message">{t('editor.leave')}</p>
        <div className="actions">
          <Button appearance="primary" onClick={keepEditing}>
            {t('editor.keepEditing')}
          </Button>
          <Button onClick={discard}>{t('editor.discard')}</Button>
        </div>
      </dialog>
    </Context.Provider>
  );
}
