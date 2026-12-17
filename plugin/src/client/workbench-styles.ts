/** CSS for the CANNESS workbench shell. Every selector is scoped by the cnw- prefix. */

export const WORKBENCH_CSS = `
.cnw-logo-mark,.cnw-logo-word{display:block}
body[data-ds-dark-theme] .cnw-logo-mark,body[data-ds-dark-theme] .cnw-logo-word{filter:invert(1)}
.cnw-sidebar{display:flex;flex-direction:column;height:100%;min-height:0;padding:10px 10px 8px;box-sizing:border-box;background:var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);font-size:14px;overflow:hidden}
.cnw-sidebar-rail{padding:14px 10px 6px;align-items:center}
.cnw-sidebar-top{display:flex;align-items:center;gap:6px;min-height:40px;margin-bottom:8px}
.cnw-brand{display:flex;align-items:center;gap:8px;flex:1;min-width:0;border:0;background:transparent;color:inherit;padding:4px 6px;border-radius:8px;cursor:pointer;font:inherit;text-align:left}
.cnw-brand:hover{background:var(--dsw-alias-interactive-bg-hover)}
.cnw-logo-word{height:19px;width:auto;max-width:100%;object-fit:contain}
.cnw-icon-button{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;flex:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);border-radius:8px;cursor:pointer}
.cnw-icon-button:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.cnw-icon-button:disabled,.cnw-button:disabled,.cnw-sidebar-new:disabled,.cnw-quick-action:disabled,.cnw-send-button:disabled,.cnw-tab:disabled{opacity:.5;cursor:default}
.cnw-sidebar-new{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;height:40px;margin:4px 0 12px;border:0;border-radius:10px;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base);font:inherit;font-weight:600;cursor:pointer}
.cnw-sidebar-new:hover{opacity:.9}
.cnw-sidebar-nav{display:flex;flex-direction:column;gap:3px}
.cnw-nav-row{display:flex;align-items:center;gap:10px;height:36px;padding:0 10px;border:0;border-radius:9px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;text-align:left}
.cnw-nav-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.cnw-nav-row[aria-current="page"]{background:var(--dsw-alias-bg-layer-3);font-weight:600}
.cnw-sidebar-spacer{flex:1;min-height:16px}
.cnw-sidebar-foot{margin-top:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1)}
.cnw-sidebar-message{margin:8px 0;padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.5;word-break:break-word}
.cnw-error{color:var(--dsw-alias-state-error-primary,#b42318)}
.cnw-notice{color:var(--dsw-alias-state-success-primary,#15803d)}
.cnw-sidebar-rail .cnw-rail-stack{display:flex;flex-direction:column;align-items:center;gap:10px;width:100%}
.cnw-rail-button{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer}
.cnw-rail-button:hover{background:var(--dsw-alias-interactive-bg-hover)}
.cnw-rail-button[aria-current="page"]{background:var(--dsw-alias-bg-layer-3)}
.cnw-rail-button:disabled{opacity:.45}
.cnw-button{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:34px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer}
.cnw-button:hover{background:var(--dsw-alias-interactive-bg-hover)}
.cnw-button-primary{border-color:transparent;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base);font-weight:500}
.cnw-button-primary:hover{opacity:.9;background:var(--dsw-alias-label-primary)}
.cnw-button-small{height:30px;padding:0 9px;font-size:12px}
.cnw-link-button{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;padding:3px 5px;border-radius:6px}
.cnw-link-button:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.cnw-link-button:disabled{opacity:.45;cursor:default}
.cnw-page{height:100%;min-height:0;overflow:auto;box-sizing:border-box;padding:32px clamp(24px,5vw,72px) 48px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
.cnw-overview{max-width:1000px;margin:0 auto}
.cnw-overview-head h1{font-size:30px;font-weight:650;letter-spacing:-.02em;margin:0 0 6px}
.cnw-overview-head p{color:var(--dsw-alias-label-secondary);font-size:14px;line-height:1.6;margin:0 0 22px}
.cnw-composer-card{border:1px solid var(--dsw-alias-border-l2);border-radius:16px;background:var(--dsw-alias-bg-layer-1);padding:14px 16px 12px;box-shadow:0 6px 24px rgba(0,0,0,.04)}
.cnw-composer-meta{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:6px}
.cnw-composer-textarea{min-height:82px;border:0;background:transparent;padding:10px 2px;resize:vertical}
.cnw-composer-textarea:focus{border-color:transparent}
.cnw-composer-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:4px}
.cnw-quick-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.cnw-quick-action{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 9px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;cursor:pointer}
.cnw-quick-action:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.cnw-send-button{display:inline-flex;align-items:center;justify-content:center;width:38px;height:38px;flex:none;border:0;border-radius:50%;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base);cursor:pointer}
.cnw-send-button:hover{opacity:.9}
.cnw-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin:20px 0 4px}
.cnw-stat-card{position:relative;border:1px solid var(--dsw-alias-border-l1);border-radius:14px;background:var(--dsw-alias-bg-layer-1);padding:14px 16px;min-height:88px;box-sizing:border-box}
.cnw-stat-label{color:var(--dsw-alias-label-secondary);font-size:12px}
.cnw-stat-value{font-size:26px;font-weight:650;line-height:1.3;margin-top:6px;font-variant-numeric:tabular-nums}
.cnw-stat-icon{position:absolute;right:14px;top:14px;color:var(--dsw-alias-label-secondary);opacity:.55}
.cnw-section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:22px 0 10px}
.cnw-section-head h2{font-size:16px;font-weight:600;margin:0}
.cnw-task-list{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);overflow:hidden}
.cnw-task-list-page{margin-top:4px}
.cnw-task-row{display:flex;align-items:center;gap:12px;width:100%;padding:13px 14px;border:0;border-bottom:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;text-align:left;box-sizing:border-box}
.cnw-task-row:last-child{border-bottom:0}
.cnw-task-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.cnw-task-dot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--dsw-alias-state-success-primary,#15803d)}
.cnw-task-dot.is-running{background:var(--dsw-alias-brand-primary,#D6452C)}
.cnw-task-main{display:flex;flex:1;min-width:0;flex-direction:column;gap:3px}
.cnw-task-title{font-size:14px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cnw-task-meta{font-size:12px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cnw-status-badge{display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:999px;font-size:11px;white-space:nowrap;flex:none}
.cnw-status-running{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#D6452C) 12%,transparent);color:var(--dsw-alias-brand-primary,#D6452C)}
.cnw-status-completed{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#15803d) 12%,transparent);color:var(--dsw-alias-state-success-primary,#15803d)}
.cnw-empty-card{border:1px dashed var(--dsw-alias-border-l2);border-radius:12px;padding:28px 20px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.6}
.cnw-panel-page{max-width:760px;margin:0 auto}
.cnw-panel-wide{max-width:980px}
.cnw-page-header{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:18px}
.cnw-page-header h1{font-size:24px;font-weight:650;margin:0}
.cnw-page-subtitle{color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.6;margin:6px 0 18px}
.cnw-tabs{display:flex;align-items:center;gap:22px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:14px}
.cnw-tab{display:inline-flex;align-items:center;gap:4px;padding:8px 2px;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;cursor:pointer}
.cnw-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-label-primary);font-weight:600}
.cnw-tab-count{font-size:11px;color:var(--dsw-alias-label-secondary)}
.cnw-search-row{margin-bottom:14px}
.cnw-search-input{max-width:420px}
.cnw-card{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:16px;margin-bottom:14px}
.cnw-card-title{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 8px;font-size:14px;font-weight:600}
.cnw-card-hint{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.55;margin:0 0 10px}
.cnw-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.cnw-spacer{flex:1}
.cnw-badge{display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:999px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);font-size:11px;white-space:nowrap}
.cnw-badge-active{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#15803d) 14%,transparent);color:var(--dsw-alias-state-success-primary,#15803d)}
.cnw-badge-lock{background:color-mix(in srgb,var(--dsw-alias-label-secondary,#677185) 14%,transparent)}
.cnw-template-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.cnw-template-card{display:flex;align-items:center;gap:12px;width:100%;padding:14px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer;box-sizing:border-box}
.cnw-template-card:hover{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l2)}
.cnw-template-card-icon{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;flex:none;border-radius:9px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary)}
.cnw-template-card-body{display:flex;flex:1;min-width:0;flex-direction:column;gap:4px}
.cnw-template-card-title{font-size:13.5px;font-weight:600}
.cnw-template-card-desc{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.45}
@media (max-width: 640px){.cnw-template-grid{grid-template-columns:1fr}}
.cnw-template{padding:12px 0;border-top:1px solid var(--dsw-alias-border-l1)}
.cnw-template:first-of-type{border-top:0;padding-top:0}
.cnw-template-summary{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:6px;font-size:13.5px;font-weight:500}
.cnw-template-prompt{white-space:pre-wrap;color:var(--dsw-alias-label-secondary);font-size:12.5px;line-height:1.55;margin:0 0 8px;max-height:120px;overflow:auto}
.cnw-select{font:inherit;font-size:13px;height:34px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:inherit;padding:0 8px;max-width:100%}
.cnw-textarea{width:100%;box-sizing:border-box;min-height:78px;resize:vertical;font:inherit;font-size:13.5px;line-height:1.6;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-base);color:inherit;outline:none}
.cnw-textarea:focus{border-color:var(--dsw-alias-brand-primary,#D6452C)}
.cnw-input{width:100%;box-sizing:border-box;height:34px;font:inherit;font-size:13px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:inherit;outline:none}
.cnw-input:focus{border-color:var(--dsw-alias-brand-primary,#D6452C)}
.cnw-field{display:block;margin-bottom:12px}
.cnw-field-label{display:block;font-size:12px;color:var(--dsw-alias-label-secondary);margin-bottom:5px}
.cnw-hint{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5;margin:8px 0 0}
.cnw-empty{padding:8px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6}
.cnw-loading{color:var(--dsw-alias-label-secondary);font-size:13px;text-align:center;padding:24px 0}
.cnw-alert{padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.5;margin:8px 0 0;word-break:break-word}
.cnw-alert-error{color:var(--dsw-alias-state-error-primary,#b42318);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#b42318) 9%,transparent)}
.cnw-alert-notice{color:var(--dsw-alias-state-success-primary,#15803d);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#15803d) 9%,transparent)}
.cnw-modal-mask{position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.28);pointer-events:auto}
.cnw-modal{width:100%;max-width:560px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 18px 60px rgba(0,0,0,.22);padding:20px}
.cnw-modal-title{font-size:17px;font-weight:600;margin:0 0 8px}
.cnw-modal-actions{display:flex;align-items:center;gap:8px;margin-top:14px}
@media (max-width: 900px){.cnw-stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width: 640px){.cnw-stats{grid-template-columns:1fr}}
`
