/** Scoped to both the standalone server panel and the embedded settings page. */
export const EVAL_CARD_CSS = `
.cne-panel{height:100%;min-height:0;overflow:auto;box-sizing:border-box;padding:38px clamp(18px,5vw,72px);background:var(--dsw-alias-bg-base)}
.cne-panel .cne-page{margin-inline:auto}
.cne-page{max-width:760px;color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.55;overflow-wrap:anywhere;container-type:inline-size}
.cne-page h2,.cne-page h3{margin:0;letter-spacing:-.015em;font-weight:600}
.cne-page h2{font-size:23px}
.cne-page h3{font-size:16px;margin-bottom:14px}
.cne-page .cne-section{margin-top:24px;padding-top:20px;border-top:1px solid var(--dsw-alias-border-l1)}
.cne-status{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-top:16px}
.cne-status strong{font-weight:500}
.cne-status small,.cne-field small,.cne-auth legend{color:var(--dsw-alias-label-secondary);font-size:12px}
.cne-indicator{display:inline-block;width:7px;height:7px;margin-inline-end:6px;vertical-align:middle;border-radius:50%;background:var(--dsw-alias-label-secondary)}
.cne-indicator[data-ready=true]{background:var(--dsw-alias-state-success-primary,#218456)}
.cne-button,.cne-reset{appearance:none;cursor:pointer;background:transparent;border:0;border-radius:9px;color:inherit;font:inherit;font-size:13px;font-weight:500;padding:7px 14px;transition:background-color .15s}
.cne-button{background:var(--dsw-alias-bg-layer-2)}
.cne-button:hover:not(:disabled),.cne-reset:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.cne-button.cne-primary{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base)}
.cne-button.cne-primary:hover:not(:disabled){background:var(--dsw-alias-label-primary);opacity:.85}
.cne-button:disabled,.cne-reset:disabled,.cne-input:disabled{opacity:.5;cursor:default}
.cne-reset{font-size:12px;padding:2px 6px;color:var(--dsw-alias-label-secondary)}
.cne-field{display:grid;grid-template-columns:minmax(140px,1fr) minmax(0,2fr);align-items:baseline;gap:5px 24px;margin-top:16px}
.cne-label{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 6px;font-size:13px;font-weight:500}
.cne-input{box-sizing:border-box;width:100%;min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:transparent;padding:8px 11px;font:inherit;font-size:13px;color:inherit}
.cne-input:focus{outline:2px solid color-mix(in srgb,currentColor 12%,transparent);border-color:var(--dsw-alias-label-secondary)}
.cne-input[aria-invalid=true]{border-color:var(--dsw-alias-state-error-primary)}
.cne-field small{display:block;margin-top:5px}
.cne-auth{display:flex;gap:4px;flex-wrap:wrap;border:0;padding:0;margin:0;min-width:0}
.cne-auth legend{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
.cne-auth label{position:relative;cursor:pointer}
.cne-auth input{position:absolute;opacity:0;pointer-events:none}
.cne-auth span{display:block;border-radius:8px;font-size:13px;padding:6px 14px;color:var(--dsw-alias-label-secondary)}
.cne-auth input:checked+span{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-weight:500}
.cne-auth input:focus-visible+span{outline:2px solid currentColor}
.cne-auth:disabled{opacity:.6}
.cne-footer{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:10px;margin-top:20px;padding:12px 0;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);position:sticky;bottom:0;z-index:1}
@container (max-width:520px){.cne-field{grid-template-columns:minmax(0,1fr)}}
`
