/**
 * client 入口（07-task A-6/A-7，执行书 §二 + DSH 契约源码实证）：
 * __ModuleLoader__.load 外壳由 tsdown banner/footer 包裹
 * （`window.__ModuleLoader__.load({ id, factory(require) { ... } })`）。
 *
 * 契约（DSH 源码实证）：packages/client/modules/src/client/system.ts:311
 * `const exports = registered.factory(this.makeRequire(...))` —— factory 返回值
 * 即 module exports 并直接存入 loadCache 供 cordis 消费；cordis 插件要求顶层
 * inject + apply。参考 DSH experimental bundle 尾部
 * `exports.apply = apply; exports.inject = inject; return module.exports;`。
 * 因此本文件用 **具名导出** `export const inject` + `export function apply`
 * （而非 createPlugin/default），tsdown output.exports:'named' 产出的
 * module.exports 顶层即 { inject, apply }。
 *
 * factory 体语义（与原 client.js 一致）：require('react') 取 React
 * （DSH client 运行时注入），注入 main 面板 slot + sidebar.panellist 图标。
 */
import * as React from 'react'
import { OllamaMonitorPanel } from './panel.ts'

const h = React.createElement

const PANEL_ID = 'ollama-monitor';

/** The sidebar panel icon. */
function PanelIcon({ size }: { size: number }) {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
  },
    h('polyline', { points: '22 12 18 12 15 21 9 3 6 12 2 12' }),
  );
}

/** 依赖服务（DSH cordis 插件契约，顶层导出）。 */
export const inject = ['slots', 'locale', 'layout'] as const;

/** 插件入口（DSH cordis 插件契约，顶层导出）：注入两个 slot。 */
export function apply(ctx: { effect: (fn: () => void, label: string) => void; slots: { inject: (name: string, fn: () => unknown) => void; register: (def: unknown, comp: unknown) => unknown } }) {
  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
  }, OllamaMonitorPanel)), 'ollama-monitor.main');

  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 20,
    label: () => 'Ollama 监控',
  }, PanelIcon)), 'ollama-monitor.panellist');
}