import { Button, Field, Input } from '@fluentui/react-components';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type { Account, Proposal } from '../../../contracts/browsing.js';
import { ApiFailure, api } from '../../api/client.js';
import { useLifetime } from '../../api/lifetime.js';
import brandIcon from '../../assets/flowslate-icon.png';
import { Icon } from '../../Icons.js';
import { useLeaveGuard } from '../../LeaveGuard.js';
import { useShell, useShellLock } from '../../Shell.js';
import { AccountMenu } from './AccountMenu.js';

export function ErrorNotice({ error }: { error: unknown }) {
  const { t } = useTranslation();
  return (
    <p role="alert" className="error">
      {t(`error.${error instanceof ApiFailure ? error.code : 'NETWORK_UNAVAILABLE'}`)}
    </p>
  );
}

export function AccountBoundary({ children }: { children: (account: Account) => ReactNode }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const guard = useLeaveGuard();
  const lifetime = useLifetime();
  const stopped = lifetime === 'exited' || (lifetime === 'stopped' && !guard.pending());
  const session = useQuery({
    queryKey: ['session'],
    queryFn: ({ signal }) => api.session(signal),
    networkMode: 'always',
  });
  const [pending, setPending] = useState<{ leave: boolean; signIn: boolean } | null>(null);
  const busy = pending !== null;
  const pendingText = pending && t(pending.signIn ? 'account.signInPending' : 'account.pending');
  const active = useRef(false);
  // An action's error stays only until the session is read successfully again.
  const [failure, setFailure] = useState<{ error: unknown; seen: number } | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [email, setEmail] = useState('');

  async function perform(action: () => Promise<unknown>, { leave = false, signIn = false } = {}) {
    if (active.current) return;
    if (leave && !(await guard.confirm({ allowNavigation: true }))) return;
    active.current = true;
    setPending({ leave, signIn });
    setFailure(null);
    await queryClient.cancelQueries();
    queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'session' });
    if (leave) navigate('/', { replace: true });
    let failed: { error: unknown } | null = null;
    try {
      await action();
    } catch (error) {
      failed = { error };
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['session'] });
      const seen = queryClient.getQueryState(['session'])?.dataUpdatedAt ?? 0;
      setFailure(failed && { ...failed, seen });
      active.current = false;
      setPending(null);
      if (signIn && !failed) {
        try {
          window.focus();
        } catch {}
      }
    }
  }
  const shell = useShell();
  useShellLock(pending?.leave ?? false);
  useEffect(() => {
    if (!stopped) return;
    try {
      window.close();
    } catch {}
    let closed = false;
    async function probe() {
      const ready = await api.restarted();
      if (closed) return;
      if (ready) window.location.reload();
      else timer = setTimeout(probe, 2500);
    }
    let timer = setTimeout(probe, 2000);
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [stopped]);
  useLayoutEffect(() => {
    shell.account(stopped || pending?.leave ? null : (session.data?.account ?? null));
    return () => shell.account(null);
  }, [shell.account, session.data?.account, stopped, pending?.leave]);
  const error = failure && session.dataUpdatedAt <= failure.seen ? failure.error : session.error;
  if (stopped)
    return (
      <main className="app-stopped">
        <Icon name="power" />
        <h1>{t('account.stopped')}</h1>
        <p>{t('account.stoppedHint')}</p>
      </main>
    );
  const current = session.data;
  if (lifetime === 'running' && !current && session.isFetching)
    return (
      <main className="account-startup account-boot">
        <div role="status" aria-label={t('account.boot')} className="account-boot-status">
          <img src={brandIcon} width="64" height="64" alt="" />
          <span className="account-boot-progress" aria-hidden="true" />
        </div>
      </main>
    );
  const startupStatus = lifetime === 'running' && (
    <>
      {error && (
        <div className="account-startup-error">
          <Icon name="warning" />
          <ErrorNotice error={error} />
        </div>
      )}
      {pending && <p role="status">{pendingText}</p>}
    </>
  );
  return (
    <>
      {lifetime !== 'running' ? (
        <div className="instance-notice" role="alert">
          <Icon name="warning" />
          {lifetime === 'restarted' ? t('account.restarted') : t('account.stopped')}
          {guard.pending() && <strong>{t('account.keepCopy')}</strong>}
          {lifetime === 'restarted' && (
            <Button
              size="small"
              icon={<Icon name="refresh" />}
              onClick={() => window.location.reload()}
            >
              {t('browse.refresh')}
            </Button>
          )}
        </div>
      ) : (
        current?.account &&
        error && (
          <div className="account-error">
            <ErrorNotice error={error} />
          </div>
        )
      )}
      {current?.account && pending ? (
        <main className="account-startup account-switching">
          <div className="account-startup-content account-switching-content">
            <img src={brandIcon} width="56" height="56" alt="" />
            <span className="account-boot-progress" aria-hidden="true" />
            <p role="status">{t(pending.signIn ? 'account.switchPending' : 'account.pending')}</p>
          </div>
        </main>
      ) : (
        <fieldset className="account-boundary" disabled={busy} aria-busy={busy}>
          {!current ? (
            <main className="account-startup">
              {lifetime === 'running' && (
                <div className="account-startup-content">
                  <h1>{t('account.unavailable')}</h1>
                  {startupStatus}
                  <Button
                    appearance="primary"
                    icon={<Icon name="refresh" />}
                    onClick={() => {
                      void session.refetch();
                    }}
                  >
                    {t('account.retry')}
                  </Button>
                </div>
              )}
            </main>
          ) : !current.tenantId ? (
            <main className="account-startup">
              <div className="account-startup-content">
                <h1>{t(proposal ? 'setup.review' : 'setup.title')}</h1>
                {startupStatus}
                {proposal ? (
                  <>
                    <p className="account-proposal">{proposal.label}</p>
                    <dl>
                      <dt>{t('setup.tenant')}</dt>
                      <dd>{proposal.tenantId}</dd>
                    </dl>
                    <div className="actions">
                      <Button
                        appearance="primary"
                        onClick={() => {
                          void perform(async () => {
                            await api.confirm(proposal.tenantId);
                            setProposal(null);
                          });
                        }}
                      >
                        {t('setup.confirm')}
                      </Button>
                      <Button
                        onClick={() => {
                          setProposal(null);
                          setFailure(null);
                        }}
                      >
                        {t('setup.other')}
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    <Button
                      appearance="primary"
                      icon={<Icon name="signIn" />}
                      onClick={() => {
                        void perform(async () => setProposal(await api.detect()), { signIn: true });
                      }}
                    >
                      {t('setup.detect')}
                    </Button>
                    <form
                      className="account-email"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void perform(async () => setProposal(await api.resolveEmail(email.trim())));
                      }}
                    >
                      <Field label={t('setup.email')}>
                        <Input
                          type="email"
                          autoComplete="email"
                          value={email}
                          required
                          onChange={(_, data) => setEmail(data.value)}
                        />
                      </Field>
                      <Button
                        type="submit"
                        icon={<Icon name="arrowRight" />}
                        aria-label={t('setup.resolve')}
                        title={t('setup.resolve')}
                        disabled={!email.trim()}
                      />
                    </form>
                  </>
                )}
              </div>
            </main>
          ) : !current.account ? (
            <main className="account-startup">
              <div className="account-startup-content">
                <h1>{t('account.title')}</h1>
                {startupStatus}
                <Button
                  appearance="primary"
                  icon={<Icon name="signIn" />}
                  onClick={() => {
                    void perform(api.login, { signIn: true });
                  }}
                >
                  {t('account.signIn')}
                </Button>
              </div>
            </main>
          ) : (
            <>
              {lifetime === 'running' && (
                <AccountMenu
                  account={current.account}
                  busy={busy}
                  switchAccount={() => {
                    void perform(
                      async () => {
                        await api.logout();
                        await api.login();
                      },
                      { leave: true, signIn: true },
                    );
                  }}
                  signOut={() => {
                    void perform(api.logout, { leave: true });
                  }}
                />
              )}
              {children(current.account)}
            </>
          )}
        </fieldset>
      )}
    </>
  );
}
