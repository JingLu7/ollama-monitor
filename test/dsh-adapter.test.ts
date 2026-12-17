// DSH 接入层适配回归测试（2026-12-16 三轮修复的固化，防止再犯）。
//
// 背景：ollama-monitor 作为 DSH bundle 接入时连续踩了三个坑，每一层都让
// "侧边栏面板不出现"，且宿主日志完全静默。本文件把三个修复各钉一条回归：
//
//  修复①（host 加载，09:38）：cordis loader 的 unwrapExports 只认 exports.default，
//    index.js 必须 `export { OllamaMonitor, OllamaMonitor as default }`，
//    否则报 "invalid plugin, expect function or object with an apply method"。
//  修复②（client 注册，09:56）：client-modules 的 locatePkgJson 用
//    createRequire(...).resolve('<pkg>/package.json') 读包声明；package.json 一旦
//    定义 exports，未列出的子路径一律不可解析（Node exports 机制），必须显式
//    导出 "./package.json"，否则包进不了 __DSH_BOOT__ 图、浏览器根本不拉 bundle。
//  修复③（client factory，10:37）：tsdown banner 包裹 __ModuleLoader__.load 时，
//    factory 体内必须先声明 `var module={exports:{}}; var exports=module.exports`
//    （CJS 运行时约定，官方 bundle 同此格式），否则 factory 执行即
//    "ReferenceError: exports is not defined"，模块物化失败、apply 永不执行。
//
// 测试策略：①②是纯结构断言（读文件即可）；③用 node:vm 模拟浏览器执行真实
// 构建产物 lib/client.js（不依赖 DSH 运行时，React 用假 require 顶替）。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const readJson = (p: string) => JSON.parse(readFileSync(join(pkgRoot, p), 'utf8')) as Record<string, unknown>

describe('适配①：host 垫片必须有 default 导出（cordis unwrapExports 契约）', () => {
  it('index.js 以 `as default` 形式导出主服务', () => {
    const src = readFileSync(join(pkgRoot, 'index.js'), 'utf8')
    expect(src).toMatch(/export\s*{[^}]*\bOllamaMonitor\s+as\s+default\b[^}]*}/)
  })

  it('垫片 index.js 的 default 解析为带 apply 的服务类（cordis 实际加载的就是垫片）', async () => {
    // vitest 会跟随 exports 映射，import 包根即加载垫片 index.js
    // @ts-expect-error index.js 是无类型垫片（JS 源），运行时由 cordis 加载
    const mod = await import('../index.js')
    const svc = mod.default as { apply?: unknown } | undefined
    expect(svc).toBeDefined()
    expect(typeof svc === 'function' || typeof svc?.apply === 'function').toBe(true)
  })
})

describe('适配②：package.json exports 必须完整（client-modules 解析契约）', () => {
  it('exports 显式包含 "./package.json"（locatePkgJson 依赖它读 dsh.client 声明）', () => {
    const pkg = readJson('package.json') as { exports?: Record<string, string> }
    expect(pkg.exports?.['./package.json']).toBe('./package.json')
  })

  it('exports 包含 "./client" 且指向真实存在的构建产物', () => {
    const pkg = readJson('package.json') as { exports?: Record<string, string> }
    const client = pkg.exports?.['./client']
    expect(client).toBe('./lib/client.js')
    expect(() => readFileSync(join(pkgRoot, client!))).not.toThrow()
  })

  it('dsh.client 声明齐备：platform=web、immediately、inject 指向 ui-layout', () => {
    const pkg = readJson('package.json') as {
      dsh?: { client?: { platform?: string; immediately?: boolean; inject?: string[] } }
    }
    const c = pkg.dsh?.client
    expect(c?.platform).toBe('web')
    expect(c?.immediately).toBe(true)
    expect(c?.inject).toContain('@deepseek-ai/dsh-client-ui-layout')
  })
})

describe('适配③：client 产物 factory 必须自带 module/exports 引导（CJS 约定）', () => {
  // 读取真实构建产物；若 lib/client.js 缺失则提示先跑 npm run build。
  const bundlePath = join(pkgRoot, 'lib', 'client.js')
  const src = (() => {
    try { return readFileSync(bundlePath, 'utf8') } catch { return '' }
  })()

  it('前置：lib/client.js 存在（缺失则先 npm run build）', () => {
    expect(src.length, 'lib/client.js 不存在，请先运行 npm run build').toBeGreaterThan(0)
  })

  it('banner 正确包裹 __ModuleLoader__.load 且 id 等于包名', () => {
    expect(src.startsWith('window.__ModuleLoader__.load({')).toBe(true)
    expect(src).toContain("@local/dsh-ollama-monitor")
  })

  it('factory 体内声明了 var module 和 var exports（修复③的核心断言）', () => {
    const factoryBody = src.slice(src.indexOf('factory:'), src.indexOf('Object.defineProperty'))
    expect(factoryBody).toMatch(/var module\s*=\s*{\s*exports:\s*{}?\s*}/)
    expect(factoryBody).toMatch(/var exports\s*=\s*module\.exports/)
  })

  it('vm 模拟浏览器执行：factory 跑通并返回 { inject, apply }', () => {
    const window: { __ModuleLoader__?: { load(reg: unknown): void } } = {}
    window.__ModuleLoader__ = { load(reg) { (this as unknown as { regs?: unknown[] }).regs ??= []; (this as unknown as { regs: unknown[] }).regs.push(reg) } }
    runInNewContext(src, { window, console })
    const regs = (window.__ModuleLoader__ as unknown as { regs: { id: string; factory(require: (s: string) => unknown): Record<string, unknown> }[] }).regs
    expect(regs).toHaveLength(1)
    expect(regs[0]!.id).toBe('@local/dsh-ollama-monitor')
    // React 用假实现顶替（真实运行时由浏览器模块表注入）
    const fakeReact = { createElement: (...a: unknown[]) => ({ tag: a[0] }), __esModule: true }
    const exports = regs[0]!.factory(() => fakeReact)
    expect(typeof exports.apply).toBe('function')
    expect(exports.inject).toEqual(['slots', 'locale', 'layout'])
  })

  it('vm 模拟 apply 执行：两个 slot（main + sidebar.panellist）都注册成功', () => {
    const window: { __ModuleLoader__?: { load(reg: unknown): void; regs?: unknown[] } } = {}
    window.__ModuleLoader__ = { load(reg) { this.regs ??= []; this.regs.push(reg) } }
    runInNewContext(src, { window, console })
    const regs = window.__ModuleLoader__.regs as { factory(require: (s: string) => unknown): { apply(ctx: unknown): void; inject: string[] } }[]
    const fakeReact = { createElement: (...a: unknown[]) => ({ tag: a[0] }), __esModule: true }
    const mod = regs[0]!.factory(() => fakeReact)
    const registered: string[] = []
    const fakeCtx = {
      effect: (fn: () => void) => fn(),
      slots: {
        inject: (_name: string, cb: () => void) => cb(),
        register: (def: { name: string }) => { registered.push(def.name); return () => {} },
      },
    }
    expect(() => mod.apply(fakeCtx)).not.toThrow()
    expect(registered).toContain('main')
    expect(registered).toContain('sidebar.panellist')
  })
})