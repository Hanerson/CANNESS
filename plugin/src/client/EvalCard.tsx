/**
 * The CANNESS settings page.
 *
 * Layout follows one reading order: what this host is (status), the one action
 * that configures it from scratch (CANNLab), then the fields it fills in, then
 * everything that only matters while diagnosing. Copy that explains rather
 * than reports lives behind a disclosure, so the page reads as a status line
 * plus three short sections instead of a wall of hints.
 */

import { useEffect, useRef } from 'react'
import { Feedback } from './feedback.tsx'
import { EVAL_CARD_CSS } from './eval-card-styles.ts'
import type { SettingsFieldState } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { CannessSettingsLocaleKey } from './locales.ts'
import type { CannlabLine, EvalCardFace, EvalCardState } from './eval-card-controller.ts'
import { probeMessage } from './probe-message.ts'

/** Props the renderer binds for the CANNESS settings section. */
export type EvalCardProps =
  PropsLocale<'settings.canness'>
  & InjectFace<EvalCardFace>

type Translate = (key: CannessSettingsLocaleKey) => string

/** Monospace stack for paths and timestamps; the theme exposes no mono token. */
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace'

/**
 * Type scale, in one place.
 *
 * Hierarchy is carried by size and weight alone, so the page has three readable
 * levels — section, body, meta — and no decorative colour.
 */
const T = {
  lede: { fontSize: 13, fontWeight: 400, lineHeight: 1.6 },
  body: { fontSize: 13, fontWeight: 400, lineHeight: 1.6 },
  meta: { fontSize: 12, fontWeight: 400, lineHeight: 1.55 },
} as const

/** Layout and surface styles; colours come only from `--dsw-alias-*` tokens. */
const S = {
  lede: { color: 'var(--dsw-alias-label-secondary)', margin: '6px 0 0' },
  statusMeta: { color: 'var(--dsw-alias-label-secondary)', margin: 0 },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  gap: { marginTop: 10 },
  tunnel: {
    fontFamily: MONO,
    color: 'var(--dsw-alias-label-primary)',
    background: 'var(--dsw-alias-bg-layer-2)',
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: 6,
    padding: '2px 6px',
  },
  disclosure: { marginTop: 14 },
  summary: {
    cursor: 'pointer',
    color: 'var(--dsw-alias-label-secondary)',
  },
  disclosureBody: { marginTop: 10 },
  log: {
    margin: '10px 0 0',
    padding: '10px 12px',
    maxHeight: 240,
    overflowY: 'auto',
    listStyle: 'none',
    fontFamily: MONO,
    fontSize: 11.5,
    lineHeight: 1.7,
    background: 'var(--dsw-alias-bg-layer-2)',
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: 8,
  },
  logLine: { display: 'flex', gap: 8, alignItems: 'baseline' },
  logTime: { color: 'var(--dsw-alias-label-secondary)', flexShrink: 0, fontVariantNumeric: 'tabular-nums' },
  logText: { wordBreak: 'break-word' },
  logDetail: { color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-all' },
  link: { color: 'var(--dsw-alias-brand-primary)', wordBreak: 'break-all' },
} as const

/** One level's colour: the only thing the log uses colour for. */
function levelColor(level: CannlabLine['level']): string {
  if (level === 'error') return 'var(--dsw-alias-state-error-primary)'
  if (level === 'warn') return 'var(--dsw-alias-state-warn-primary)'
  if (level === 'done') return 'var(--dsw-alias-state-success-primary)'
  return 'var(--dsw-alias-label-primary)'
}

/**
 * Wall-clock time of one log line, local to the browser.
 * @param at - epoch milliseconds the Host stamped.
 * @returns `HH:MM:SS`, or an empty string for an unusable value.
 */
function stepTime(at: number): string {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString(undefined, { hour12: false })
}

function Section({ title, children }: { title: string, children: React.ReactNode }) {
  return <section className="cne-section"><h3>{title}</h3>{children}</section>
}

function ServerForm({ state, props, children }: { state: EvalCardState; props: EvalCardProps; children: React.ReactNode }) {
  const { t } = props
  const discard = useRef(props.discard)
  discard.current = props.discard
  useEffect(() => () => { discard.current() }, [])
  useEffect(() => {
    if (!state.showSaved) return
    const timer = window.setTimeout(props.dismissSaved, 2400)
    return () => window.clearTimeout(timer)
  }, [state.showSaved, state.savedToken, props.dismissSaved])
  if (!state.available) return <Feedback kind="info">{t('unavailable')}</Feedback>
  return (
    <>
      {!state.writable && <Feedback kind="info">{t('readOnly')}</Feedback>}
      {children}
      <div className="cne-footer">
        {state.failed ? <Feedback kind="error">{t('saveFailed')}</Feedback>
          : state.showSaved && <Feedback key={state.savedToken} kind="success">{t('saved')}</Feedback>}
        <button className="cne-button cne-primary" type="button" disabled={!state.dirty || state.invalid || state.saving} onClick={props.save}>
          {state.saving ? t('saving') : t('save')}
        </button>
      </div>
    </>
  )
}

function Field({ id, label, hint, field, disabled, t, onEdit, onReset, numeric, secret }: {
  id: string; label: string; hint: string; field: SettingsFieldState; disabled: boolean; t: Translate
  onEdit: (text: string) => void; onReset?: () => void; numeric?: boolean; secret?: boolean
}) {
  return (
    <div className="cne-field">
      <div className="cne-label">
        <label htmlFor={id}>{label}</label>
        {field.overridden && onReset && <button type="button" className="cne-reset" title={t('overridden')}
          disabled={disabled} onClick={onReset}>{t('reset')}</button>}
      </div>
      <div>
        <input id={id} className="cne-input" value={field.text} type={secret ? 'password' : 'text'}
          inputMode={numeric ? 'decimal' : undefined} autoComplete={secret ? 'new-password' : 'off'} spellCheck={false}
          disabled={disabled} aria-invalid={field.invalid} aria-describedby={`${id}-hint`}
          onChange={event => { onEdit(event.currentTarget.value) }} />
        <small id={`${id}-hint`}>{hint}</small>
        {field.invalid && <Feedback kind="error">{t('invalid')}</Feedback>}
      </div>
    </div>
  )
}

/** One settings value row, with the labels every field on this card shares. */
function valueField(
  id: string,
  label: string,
  hint: string,
  field: SettingsFieldState,
  disabled: boolean,
  t: Translate,
  onEdit: (text: string) => void,
  onReset: () => void,
  numeric = false,
) {
  return (
    <Field id={id} label={label} hint={hint} t={t} field={field} disabled={disabled}
      numeric={numeric} onEdit={onEdit} onReset={onReset} />
  )
}

/** The CANNLab panel: one action, a compact status, and the trace behind a disclosure. */
function CannlabPanel({ state, props, t }: {
  state: ReturnType<EvalCardFace['hooks']['evalCard']['getSnapshot']>
  props: EvalCardProps
  t: Translate
}) {
  const connecting = state.cannlab.status === 'running'
  const last = state.cannlab.lines[state.cannlab.lines.length - 1]
  const logTail = last === undefined
    ? t('cannlabLogEmpty')
    : `${last.text}${last.detail.length > 0 ? ` · ${last.detail}` : ''}`
  return (
    <>
      <p style={{ ...T.body, ...S.statusMeta }}>
        <span aria-hidden="true" className="cne-indicator" data-ready={state.cannlab.signedIn} />
        {' '}
        {state.cannlab.signedIn
          ? `${t('cannlabSignedIn')}${state.cannlab.account.length > 0 ? ` · ${state.cannlab.account}` : ''}`
          : t('cannlabSignedOut')}
        {state.cannlab.applied.length > 0
          ? (
              <>
                <span style={{ color: 'var(--dsw-alias-border-l2)' }}>{'  ·  '}</span>
                {`${t('cannlabApplied')} `}
                <span style={S.tunnel}>{state.cannlab.applied}</span>
              </>
            )
          : null}
      </p>

      <div style={{ ...S.row, ...S.gap }}>
        <button
          type="button"
          className={state.cannlab.applied.length > 0 ? 'cne-button' : 'cne-button cne-primary'}
          disabled={connecting || state.saving}
          onClick={() => { props.connectCannlab() }}
        >
          {connecting ? t('cannlabConnecting') : t('cannlabConnect')}
        </button>
        {state.cannlab.applied.length > 0
          ? (
              <button
                type="button"
                className="cne-button"
                disabled={connecting}
                onClick={() => { props.disconnectCannlab() }}
              >
                {t('cannlabDisconnect')}
              </button>
            )
          : null}
      </div>

      {state.cannlab.authorizeUrl.length > 0
        ? (
            <p style={{ ...T.meta, margin: '10px 0 0' }}>
              {`${t('cannlabOpenAuth')} `}
              <a style={S.link} href={state.cannlab.authorizeUrl} target="_blank" rel="noreferrer">{state.cannlab.authorizeUrl}</a>
            </p>
          )
        : null}

      {state.cannlab.status === 'error'
        ? (
            <>
              <Feedback kind="error">
                {`${t('cannlabFailed')}: ${state.cannlab.reason}`}
              </Feedback>
              {/* A failed attempt opens its trace unconditionally: this is the
                  one moment the log is the whole point, and a disclosure the
                  user must also open hides it exactly then. */}
              <ol style={S.log}>
                {state.cannlab.lines.map((line, index) => (
                  <li key={`${line.at}-${index}`} style={S.logLine}>
                    <span style={S.logTime}>{stepTime(line.at)}</span>
                    <span style={{ ...S.logText, color: levelColor(line.level) }}>{line.text}</span>
                    {line.detail.length > 0 ? <span style={S.logDetail}>{line.detail}</span> : null}
                  </li>
                ))}
              </ol>
            </>
          )
        : (
            <details style={S.disclosure}>
              <summary style={{ ...T.meta, ...S.summary }}>
                {`${t('cannlabLogTitle')} · ${t('logCount').replace('{n}', String(state.cannlab.lines.length))} · ${logTail}`}
              </summary>
              {state.cannlab.lines.length === 0
                ? <p style={{ ...T.meta, margin: '8px 0 0' }}>{t('cannlabLogEmpty')}</p>
                : (
                    <ol style={S.log}>
                      {state.cannlab.lines.map((line, index) => (
                        <li key={`${line.at}-${index}`} style={S.logLine}>
                          <span style={S.logTime}>{stepTime(line.at)}</span>
                          <span style={{ ...S.logText, color: levelColor(line.level) }}>{line.text}</span>
                          {line.detail.length > 0 ? <span style={S.logDetail}>{line.detail}</span> : null}
                        </li>
                      ))}
                    </ol>
                  )}
            </details>
          )}

      <details style={S.disclosure}>
        <summary style={{ ...T.meta, ...S.summary }}>{t('cannlabMore')}</summary>
        <div style={S.disclosureBody}>
          <p style={{ ...T.meta, margin: '0 0 10px' }}>{t('cannlabAbout')}</p>
          <p style={{ ...T.meta, margin: '0 0 12px' }}>{t('cannlabHint')}</p>
          <label htmlFor="canness-cannlab-instance" style={{ ...T.meta, display: 'block', marginBottom: 4 }}>
            {t('cannlabInstance')}
          </label>
          <input
            id="canness-cannlab-instance"
            type="text"
            value={state.cannlab.instance}
            placeholder={t('cannlabInstancePlaceholder')}
            disabled={connecting}
            onChange={(event) => { props.setCannlabInstance(event.currentTarget.value) }}
            className="cne-input"
            style={{ maxWidth: 320 }}
          />
          <p style={{ ...T.meta, margin: '6px 0 0' }}>{t('cannlabInstanceHint')}</p>
        </div>
      </details>
    </>
  )
}

/** Render the CANNESS remote-host settings page. */
export function EvalCard(props: EvalCardProps) {
  const { t } = props
  const state = props.useEvalCard(snapshot => snapshot)
  const disabled = !state.writable || state.saving
  const probing = state.probeStatus === 'running'

  const probeTail = state.probeStatus === 'ok'
    ? t('probeOk')
    : state.probeStatus === 'error' ? probeMessage(t, state.probeReason, state.probeDetail) : t('probeIdle')

  return (
    <div className="cne-page">
      <style>{EVAL_CARD_CSS}</style>
      <header>
        <h2>{t('title')}</h2>
        <p style={{ ...T.lede, ...S.lede }}>{t('description')}</p>
      </header>

      {state.available
        ? (
            <div className="cne-status">
              <strong>
                <span aria-hidden="true" className="cne-indicator" data-ready={state.ready} />
                {state.ready ? state.readyTarget : t('notReady')}
              </strong>
              {state.ready && <small>{t('badgeReady')} · {state.readyAuth === 'password' ? t('authPassword') : t('authKey')}</small>}
              <button
                type="button"
                className="cne-button"
                title={t('probeHint')}
                disabled={probing || state.saving}
                onClick={() => { props.testConnection() }}
              >
                {probing ? t('probing') : t('probe')}
              </button>
              {(state.probeStatus === 'ok' || state.probeStatus === 'error') && (
                <Feedback kind={state.probeStatus === 'ok' ? 'success' : 'error'}>{probeTail}</Feedback>
              )}
            </div>
          )
        : null}

      <ServerForm props={props} state={state}>
        <Section title={t('cannlab')}>
          <CannlabPanel state={state} props={props} t={t} />
        </Section>

        <Section title={t('connection')}>
          {valueField('canness-host', t('host'), t('hostHint'), state.host, disabled, t,
            text => { props.edit('host', text) }, () => { props.resetField('host') })}
          {valueField('canness-port', t('port'), t('portHint'), state.port, disabled, t,
            text => { props.edit('port', text) }, () => { props.resetField('port') }, true)}
          {valueField('canness-username', t('username'), t('usernameHint'), state.username, disabled, t,
            text => { props.edit('username', text) }, () => { props.resetField('username') })}
        </Section>

        <Section title={t('credentials')}>
          <fieldset className="cne-auth" disabled={disabled}>
            <legend>{t('authMode')}</legend>
            {(['password', 'key'] as const).map(mode => (
              <label key={mode}>
                <input name="canness-auth" type="radio" value={mode} checked={state.usePassword === (mode === 'password')}
                  onChange={() => { props.setUsePassword(mode === 'password') }} />
                <span>{mode === 'password' ? t('authPassword') : t('authKey')}</span>
              </label>
            ))}
          </fieldset>
          {state.usePassword ? (
            <Field id="canness-password" label={t('password')} secret t={t}
              hint={`${state.passwordConfigured ? t('passwordSet') : t('passwordUnset')} · ${t('passwordHint')}`}
              disabled={!state.passwordWritable || state.saving} field={state.password}
              onEdit={text => { props.edit('password', text) }} />
          ) : valueField('canness-private-key', t('privateKeyPath'), t('privateKeyPathHint'), state.privateKeyPath, disabled, t,
            text => { props.edit('privateKeyPath', text) }, () => { props.resetField('privateKeyPath') })}
          <details style={S.disclosure}>
            <summary style={{ ...T.meta, ...S.summary }}>{t('authMode')}</summary>
            <p style={{ ...T.meta, margin: '8px 0 0' }}>{t('authModeHint')}</p>
          </details>
        </Section>

        <Section title={t('directories')}>
          {valueField('canness-inbox', t('inbox'), t('inboxHint'), state.inbox, disabled, t,
            text => { props.edit('inbox', text) }, () => { props.resetField('inbox') })}
          {valueField('canness-outbox', t('outbox'), t('outboxHint'), state.outbox, disabled, t,
            text => { props.edit('outbox', text) }, () => { props.resetField('outbox') })}
          {valueField('canness-read-roots', t('readRoots'), t('readRootsHint'), state.readRoots, disabled, t,
            text => { props.edit('readRoots', text) }, () => { props.resetField('readRoots') })}
        </Section>

        <Section title={t('targetReviewTitle')}>
          <div style={S.row}>
            <button type="button" className="cne-button"
              disabled={!state.targetReviewAvailable || state.targetReviewStatus === 'loading'}
              onClick={props.refreshTargetReview}
            >
              {t('targetReviewRefresh')}
            </button>
            {state.targetReviewStatus === 'loading' ? <Feedback kind="info">{t('targetReviewLoading')}</Feedback> : null}
            {state.targetReviewStatus === 'error' ? <Feedback kind="error">{t('targetReviewFailed')}</Feedback> : null}
            {state.targetReviewStatus === 'ready' && state.targetReview === null
              ? <Feedback kind="info">{t('targetReviewEmpty')}</Feedback> : null}
          </div>
          {state.targetReview === null ? null : (
            <>
              <dl style={{ ...T.body, ...S.statusMeta, margin: '10px 0', display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '2px 12px' }}>
                <dt>{t('targetReviewOperator')}</dt>
                <dd style={{ margin: 0 }}>{state.targetReview.operator}</dd>
                <dt>{t('targetReviewDeclared')}</dt>
                <dd style={{ margin: 0 }}>{state.targetReview.declared === null
                  ? t('targetReviewUnknown')
                  : `${state.targetReview.declared.soc} · ${state.targetReview.declared.npuArch}`}</dd>
                <dt>{t('targetReviewDetected')}</dt>
                <dd style={{ margin: 0 }}>{state.targetReview.detected === null
                  ? (state.targetReview.detectedSoc ?? t('targetReviewUnknown'))
                  : `${state.targetReview.detected.soc} · ${state.targetReview.detected.npuArch}`}</dd>
              </dl>
              <button type="button" className="cne-button" onClick={props.stageTargetReview}
                disabled={disabled || state.targetApproval.text === state.targetReview.approvalId}
              >
                {t('targetReviewStage')}
              </button>
            </>
          )}
          {valueField('canness-target-approval', t('targetApproval'), t('targetApprovalHint'), state.targetApproval, disabled, t,
            text => { props.edit('targetApproval', text) }, () => { props.resetField('targetApproval') })}
        </Section>

        <details style={S.disclosure}>
          <summary style={{ ...T.meta, ...S.summary }}>{t('advanced')}</summary>
          <div style={S.disclosureBody}>
            {valueField('canness-host-fingerprint', t('hostFingerprint'), t('hostFingerprintHint'), state.hostFingerprint, disabled, t,
              text => { props.edit('hostFingerprint', text) }, () => { props.resetField('hostFingerprint') })}
            {valueField('canness-device', t('device'), t('deviceHint'), state.device, disabled, t,
              text => { props.edit('device', text) }, () => { props.resetField('device') })}
            {valueField('canness-device-lock', t('deviceLock'), t('deviceLockHint'), state.deviceLock, disabled, t,
              text => { props.edit('deviceLock', text) }, () => { props.resetField('deviceLock') })}
            {valueField('canness-set-env', t('setEnv'), t('setEnvHint'), state.setEnv, disabled, t,
              text => { props.edit('setEnv', text) }, () => { props.resetField('setEnv') })}
            {valueField('canness-timeout', t('timeoutSec'), t('timeoutSecHint'), state.timeoutSec, disabled, t,
              text => { props.edit('timeoutSec', text) }, () => { props.resetField('timeoutSec') }, true)}
            {valueField('canness-poll', t('pollIntervalMs'), t('pollIntervalMsHint'), state.pollIntervalMs, disabled, t,
              text => { props.edit('pollIntervalMs', text) }, () => { props.resetField('pollIntervalMs') }, true)}
            {valueField('canness-max-iterations', t('maxIterations'), t('maxIterationsHint'), state.maxIterations, disabled, t,
              text => { props.edit('maxIterations', text) }, () => { props.resetField('maxIterations') }, true)}
            {valueField('canness-max-compile', t('maxCompileRetries'), t('maxCompileRetriesHint'), state.maxCompileRetries, disabled, t,
              text => { props.edit('maxCompileRetries', text) }, () => { props.resetField('maxCompileRetries') }, true)}
            {valueField('canness-negative-streak', t('negativeStreakLimit'), t('negativeStreakLimitHint'), state.negativeStreakLimit, disabled, t,
              text => { props.edit('negativeStreakLimit', text) }, () => { props.resetField('negativeStreakLimit') }, true)}
            {valueField('canness-convergence', t('convergenceThreshold'), t('convergenceThresholdHint'), state.convergenceThreshold, disabled, t,
              text => { props.edit('convergenceThreshold', text) }, () => { props.resetField('convergenceThreshold') }, true)}
          </div>
        </details>
      </ServerForm>
    </div>
  )
}
