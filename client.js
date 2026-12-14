window.__ModuleLoader__.load({
  id: '@local/dsh-ollama-monitor',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const PANEL_ID = 'ollama-monitor';
    const API_LIST = '/api/ollama-monitor/tasks';
    const API_DETAIL = '/api/ollama-monitor/task';
    const API_STATS = '/api/ollama-monitor/stats';
    const POLL_MS = 2000;

    // ===== Formatting helpers =====

    function fmtDuration(ms) {
      if (ms === null || ms === undefined) return '—';
      if (ms < 0) ms = 0;
      if (ms < 1000) return Math.round(ms) + 'ms';
      const s = ms / 1000;
      if (s < 60) return s.toFixed(1) + 's';
      const m = Math.floor(s / 60);
      return m + 'm ' + Math.round(s % 60) + 's';
    }

    function fmtNum(n) {
      if (n === null || n === undefined) return '—';
      return n.toLocaleString('en-US');
    }

    function fmtMiB(n) {
      if (n === null || n === undefined) return '—';
      return n.toFixed(0) + ' MiB';
    }

    function fmtTime(ts) {
      if (!ts) return '—';
      const d = new Date(ts);
      return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function fmtDate(ts) {
      if (!ts) return '—';
      const d = new Date(ts);
      return d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
    }

    function dayStart(ts) {
      const d = new Date(ts);
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    }

    // ===== P0-1（02-task 执行书 §2.3）：journal 断档警示 =====
    // 文案红线：只写"监控断档"，不写"ollama 中断"——监控无权断言 ollama 状态
    // （纯只读定位）。ollama 长期空闲时警示条持续悬挂是正确行为（《01-说明书》）。
    const GAP_WARN_MS = 300000;   // 断档 >5min 黄色警示线（与 host 侧同值）
    const GAP_LOST_MS = 3600000;  // 断档 >1h：历史无法补回（与 host 侧同值）

    /**
     * 警示条数据；无警示返回 null。分支按执行书 §2.3 表格顺序：
     *  ① gapMs > 1h → 黄 + "超过 1 小时的历史无法补回"追加文案；
     *  ② gapMs > 5min → 黄；③ down 且 retryCount ≥5 → 红；④ parseFailCount >0
     *  且 following/degraded → 黄（日志格式异常）。
     * gapMs 进行中（未恢复）由 host 快照按 now-gapStartTs 结算；区间展示：
     * 恢复中"起–现在"，已结算"起–止"。消失条件：following 且无断档 → null
     * （2 个轮询周期 ≈4s 内，验收 3b）。
     */
    function journalWarning(journal) {
      if (!journal) return null;
      const { status, gapMs, retryCount, parseFailCount, gapStartTs, gapEndTs } = journal;
      const gapMsNum = typeof gapMs === 'number' ? gapMs : null;
      if (gapMsNum !== null && gapMsNum > GAP_WARN_MS) {
        const live = status === 'reconnecting' || status === 'down';
        const dur = fmtDuration(gapMsNum);
        const range = gapStartTs !== null && gapStartTs !== undefined
          ? (live && gapEndTs === null
            ? `${fmtTime(gapStartTs)}–现在`
            : (gapEndTs !== null && gapEndTs !== undefined
              ? `${fmtTime(gapStartTs)}–${fmtTime(gapEndTs)}`
              : fmtTime(gapStartTs)))
          : '';
        const suffix = gapMsNum > GAP_LOST_MS ? '；超过 1 小时的历史无法补回' : '';
        return { color: 'warn', text: `监控断档 ${dur}${range ? `（${range}）` : ''}，期间任务数据可能不完整${suffix}` };
      }
      if (status === 'down' && retryCount >= 5) {
        return { color: 'error', text: `journal 连接反复失败（${retryCount} 次），监控可能长期中断` };
      }
      if (parseFailCount > 0 && (status === 'following' || status === 'degraded')) {
        return { color: 'warn', text: `日志格式异常：连续 ${parseFailCount} 行无法解析，监控断档判定可能不准` };
      }
      return null;
    }

    /** Convert a camelCase API task object to snake_case for rendering.
     *  Handles runs of capitals correctly (memoryMiB -> memory_mib, not memory_mi_b). */
    function toSnake(task) {
      if (!task) return task;
      const out = {};
      for (const [k, v] of Object.entries(task)) {
        const snake = k
          .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
          .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
          .toLowerCase();
        out[snake] = v;
      }
      return out;
    }

    /** Normalize API booleans/ints to 1/0/null for === comparisons. */
    function tri(v) {
      if (v === null || v === undefined) return null;
      return v ? 1 : 0;
    }

    // ===== Shared style tokens =====

    const S = {
      card: {
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 8,
        padding: '10px 12px',
        marginBottom: 8,
        cursor: 'pointer',
      },
      label: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 },
      value: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500, fontSize: 12 },
      sectionTitle: { fontSize: 13, fontWeight: 600, marginBottom: 8, color: 'var(--dsw-alias-label-primary)' },
      badge: (bg, fg) => ({
        fontSize: 11, padding: '1px 8px', borderRadius: 4,
        background: bg, color: fg, fontWeight: 500,
      }),
    };

    // ===== Stat block =====

    function StatBlock({ label, value, sub }) {
      return h('div', { style: { flex: 1, minWidth: 90 } },
        h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginBottom: 2 } }, label),
        h('div', { style: { fontSize: 16, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, value),
        sub ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, sub) : null,
      );
    }

    // ===== Task card (list view) =====

    function TaskCard({ task, onClick }) {
      const running = task.status === 'running';
      const stale = task.status === 'stale';
      // P0-2: 三值状态徽标——running 黄色"运行中"、stale 灰色"中断"、completed 绿色"已完成"。
      // stale 灰色与"截断"红色徽标区分（执行书 A-8）。
      const statusColor = running
        ? 'var(--dsw-alias-state-warn-primary)'
        : stale ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-success-primary)';
      const statusText = running ? '运行中' : stale ? '中断' : '已完成';

      const cacheHit = tri(task.cache_hit);
      const cacheText = cacheHit === 1
        ? `缓存命中 ${fmtNum(task.cache_n_past)} tok`
        : cacheHit === 0 ? '缓存未命中 (SWA)' : '—';
      const cacheColor = cacheHit === 1
        ? 'var(--dsw-alias-state-success-primary)'
        : cacheHit === 0 ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)';

      return h('div', { style: S.card, onClick },
        // Header
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 } },
          h('span', { style: { fontWeight: 600, fontSize: 14, color: 'var(--dsw-alias-label-primary)' } },
            'task ' + task.task_id),
          h('span', { style: S.badge(statusColor, 'var(--dsw-alias-bg-base)') }, statusText),
          tri(task.truncated) === 1 ? h('span', { style: S.badge('var(--dsw-alias-state-error-primary)', 'var(--dsw-alias-bg-base)') }, '截断') : null,
          h('span', { style: { marginLeft: 'auto', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
            fmtTime(task.start_ts)),
        ),
        // Source + HTTP
        h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginBottom: 4 } },
          task.http_ip ? `${task.http_ip} (${tri(task.http_local) === 1 ? '本机' : '局域网'})` : '—',
          task.http_status ? ` · ${task.http_status} · ${fmtDuration((task.http_seconds ?? 0) * 1000)}` : '',
          task.http_path ? ` · ${task.http_path}` : '',
        ),
        // Prompt + cache
        h('div', { style: { display: 'flex', gap: 16, fontSize: 12, marginBottom: 4, flexWrap: 'wrap' } },
          h('span', { style: S.label }, 'prompt ', h('span', { style: S.value }, fmtNum(task.prompt_tokens) + ' tok')),
          h('span', { style: { color: cacheColor, fontSize: 12 } }, cacheText),
        ),
        // Timing
        h('div', { style: { display: 'flex', gap: 16, fontSize: 12, flexWrap: 'wrap' } },
          h('span', { style: S.label }, 'prefill ', h('span', { style: S.value },
            fmtDuration(task.prefill_ms) + ' · ' + (task.prefill_tok_per_sec ? fmtNum(Math.round(task.prefill_tok_per_sec)) + ' t/s' : '—'))),
          h('span', { style: S.label }, 'decode ', h('span', { style: S.value },
            // P0-2: live 显示条件按 status 判定——running 显示"进行中"；
            // stale/completed 显示最后已知 decode 值或 —（stale 不显示进行中，
            // 避免 liveGen 残留值误导为仍在推理）。
            running && task.live_gen !== null
              ? `进行中 ${fmtNum(task.live_gen)} tok @ ${task.live_tg ? task.live_tg.toFixed(1) : '—'} t/s`
              : fmtDuration(task.decode_ms) + ' · ' + (task.decode_tok_per_sec ? fmtNum(Math.round(task.decode_tok_per_sec)) + ' t/s' : '—'))),
          h('span', { style: S.label }, 'total ', h('span', { style: S.value }, fmtDuration(task.total_ms))),
        ),
        // Memory
        task.memory_mib !== null ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 4 } },
          `内存 ${fmtMiB(task.memory_mib)} · ${task.memory_checkpoints} ckpt`) : null,
      );
    }

    // ===== Detail view =====

    function DetailRow({ label, value }) {
      if (value === null || value === undefined || value === '') return null;
      return h('div', { style: { display: 'flex', padding: '3px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)', fontSize: 12 } },
        h('span', { style: { color: 'var(--dsw-alias-label-secondary)', minWidth: 140 } }, label),
        h('span', { style: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500, flex: 1 } }, value),
      );
    }

    function DetailView({ taskId, onBack }) {
      const [data, setData] = React.useState(null);
      const [loading, setLoading] = React.useState(true);

      React.useEffect(() => {
        let alive = true;
        fetch(`${API_DETAIL}/${taskId}`, { cache: 'no-store' })
          .then(r => r.ok ? r.json() : null)
          .then(d => { if (alive) { setData(d ? { task: toSnake(d.task), raw: d.raw ?? [] } : null); setLoading(false); } })
          .catch(() => { if (alive) setLoading(false); });
        return () => { alive = false; };
      }, [taskId]);

      if (loading) return h('div', { style: { padding: 24, color: 'var(--dsw-alias-label-secondary)' } }, '加载中…');
      if (!data || !data.task) return h('div', { style: { padding: 24 } },
        h('button', { onClick: onBack, style: { marginBottom: 12 } }, '← 返回'),
        h('div', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, '任务不存在'),
      );

      const t = data.task;
      const raw = data.raw ?? [];
      const running = t.status === 'running';
      const stale = t.status === 'stale';

      return h('div', { style: { padding: 16 } },
        // Back button
        h('button', {
          onClick: onBack,
          style: {
            marginBottom: 12, padding: '4px 12px', cursor: 'pointer',
            background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l1)',
            borderRadius: 6, color: 'var(--dsw-alias-label-primary)',
          },
        }, '← 返回列表'),

        // Header
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 } },
          h('span', { style: { fontSize: 18, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, 'task ' + t.task_id),
          // P0-2: 详情页同样三值徽标（卡片/详情页状态判定一致）。
          h('span', { style: S.badge(
            running ? 'var(--dsw-alias-state-warn-primary)'
              : stale ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-success-primary)',
            'var(--dsw-alias-bg-base)') },
            running ? '运行中' : stale ? '中断' : '已完成'),
          tri(t.truncated) === 1 ? h('span', { style: S.badge('var(--dsw-alias-state-error-primary)', 'var(--dsw-alias-bg-base)') }, '截断') : null,
        ),

        // Basic info
        h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
          h('div', { style: S.sectionTitle }, '基本信息'),
          h(DetailRow, { label: '开始时间', value: new Date(t.start_ts).toLocaleString('zh-CN') }),
          h(DetailRow, { label: '结束时间', value: t.end_ts ? new Date(t.end_ts).toLocaleString('zh-CN') : null }),
          h(DetailRow, { label: '耗时', value: fmtDuration(t.total_ms) }),
          h(DetailRow, { label: 'Slot ID', value: t.slot_id }),
          h(DetailRow, { label: '上下文窗口', value: t.n_ctx_slot ? fmtNum(t.n_ctx_slot) : null }),
          h(DetailRow, { label: 'n_keep', value: t.n_keep }),
        ),

        // Prompt & cache
        h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
          h('div', { style: S.sectionTitle }, 'Prompt 与缓存'),
          h(DetailRow, { label: 'Prompt tokens', value: fmtNum(t.prompt_tokens) }),
          h(DetailRow, { label: '缓存命中', value: tri(t.cache_hit) === 1 ? `是 (${fmtNum(t.cache_n_past)} tok)` : tri(t.cache_hit) === 0 ? '否 (SWA)' : null }),
          h(DetailRow, { label: '缓存来源', value: t.cache_source }),
          h(DetailRow, { label: 'Init sampler', value: t.init_sampler_ms ? fmtDuration(t.init_sampler_ms) : null }),
        ),

        // Performance
        h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
          h('div', { style: S.sectionTitle }, '性能'),
          h(DetailRow, { label: 'Prefill 耗时', value: t.prefill_ms ? fmtDuration(t.prefill_ms) : null }),
          h(DetailRow, { label: 'Prefill tokens', value: t.prefill_tokens ? fmtNum(t.prefill_tokens) : null }),
          h(DetailRow, { label: 'Prefill 速度', value: t.prefill_tok_per_sec ? fmtNum(Math.round(t.prefill_tok_per_sec)) + ' tok/s' : null }),
          h(DetailRow, { label: 'Prefill ms/token', value: t.prefill_ms_per_token ? t.prefill_ms_per_token.toFixed(2) + ' ms' : null }),
          h(DetailRow, { label: 'Decode 耗时', value: t.decode_ms ? fmtDuration(t.decode_ms) : null }),
          h(DetailRow, { label: 'Decode tokens', value: t.decode_tokens ? fmtNum(t.decode_tokens) : null }),
          h(DetailRow, { label: 'Decode 速度', value: t.decode_tok_per_sec ? fmtNum(Math.round(t.decode_tok_per_sec)) + ' tok/s' : null }),
          h(DetailRow, { label: 'Decode ms/token', value: t.decode_ms_per_token ? t.decode_ms_per_token.toFixed(2) + ' ms' : null }),
          h(DetailRow, { label: 'Total 耗时', value: fmtDuration(t.total_ms) }),
          h(DetailRow, { label: 'Total tokens', value: fmtNum(t.total_tokens) }),
        ),

        // HTTP
        h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
          h('div', { style: S.sectionTitle }, 'HTTP 请求'),
          h(DetailRow, { label: '状态码', value: t.http_status }),
          h(DetailRow, { label: '耗时', value: t.http_seconds ? fmtDuration(t.http_seconds * 1000) : null }),
          h(DetailRow, { label: '来源 IP', value: t.http_ip ? `${t.http_ip} (${tri(t.http_local) === 1 ? '本机' : '局域网'})` : null }),
          h(DetailRow, { label: '方法', value: t.http_method }),
          h(DetailRow, { label: '路径', value: t.http_path }),
        ),

        // Memory & graphs
        h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
          h('div', { style: S.sectionTitle }, '内存与计算图'),
          h(DetailRow, { label: '内存占用', value: t.memory_mib ? fmtMiB(t.memory_mib) : null }),
          h(DetailRow, { label: 'Checkpoints', value: t.memory_checkpoints }),
          h(DetailRow, { label: 'Checkpoint 大小', value: t.checkpoint_size_mib ? fmtMiB(t.checkpoint_size_mib) : null }),
          h(DetailRow, { label: 'Graphs reused', value: t.graphs_reused ? fmtNum(t.graphs_reused) : null }),
          h(DetailRow, { label: 'Graph reallocs (same/changed)', value: t.graph_reallocs_same !== null ? `${t.graph_reallocs_same} / ${t.graph_reallocs_changed}` : null }),
        ),

        // Sampler
        t.sampler_params ? h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
          h('div', { style: S.sectionTitle }, 'Sampler 参数'),
          h('pre', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap', margin: 0 } }, t.sampler_params),
        ) : null,

        // Release info
        h('div', { style: { ...S.card, cursor: 'default', marginBottom: 12 } },
          h('div', { style: S.sectionTitle }, '结束信息'),
          // P0-2: stale 任务显示"中断（最后活动 HH:MM:SS）"——endTs 语义是最后可观测
          // 活动时间，不是真实结束时间（真实结束时间不可知）。
          stale ? h(DetailRow, { label: '中断', value: `最后活动 ${fmtTime(t.end_ts)}` }) : null,
          h(DetailRow, { label: 'Release n_tokens', value: t.release_n_tokens ? fmtNum(t.release_n_tokens) : null }),
          h(DetailRow, { label: '截断', value: tri(t.truncated) === 1 ? '是' : tri(t.truncated) === 0 ? '否' : null }),
        ),

        // Raw journal lines
        h('div', { style: { ...S.card, cursor: 'default' } },
          h('div', { style: S.sectionTitle }, `原始日志 (${raw.length} 行)`),
          h('div', { style: {
            maxHeight: 400, overflowY: 'auto', fontSize: 11,
            fontFamily: 'monospace', color: 'var(--dsw-alias-label-secondary)',
            background: 'var(--dsw-alias-bg-layer-2)', borderRadius: 6, padding: 8,
          } },
            raw.map((r, i) => h('div', { key: i, style: { marginBottom: 2, whiteSpace: 'pre-wrap', wordBreak: 'break-all' } },
              h('span', { style: { color: 'var(--dsw-alias-label-secondary)', marginRight: 8 } }, fmtTime(r.ts)),
              r.line,
            )),
          ),
        ),
      );
    }

    // ===== Main panel =====

    function OllamaMonitorPanel() {
      const [tasks, setTasks] = React.useState([]);
      const [stats, setStats] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [selectedTaskId, setSelectedTaskId] = React.useState(null);
      const [filter, setFilter] = React.useState('all'); // 'all' | 'today' | 'week'
      const [customRange, setCustomRange] = React.useState({ start: '', end: '' });
      // P0-1（02-task §2.3 步骤 1）：journal 状态快照（/tasks 与 /stats 响应都带，
      // 取任一即可；这里从列表响应读）。null = 未收到/旧版 host，不渲染警示条。
      const [journal, setJournal] = React.useState(null);
      // P1-2（08-task A-3）：列表区 ref，供筛选切换回顶。声明在函数体顶部、与
      // useState 并列（讨论书 §四.1）；client.js:4 已 require('react')，useRef 不缺引入。
      const listRef = React.useRef(null);

      // Poll task list and stats
      React.useEffect(() => {
        if (selectedTaskId !== null) return; // Don't poll when viewing detail
        let alive = true;
        const tick = () => {
          // Build query params based on filter
          let params = new URLSearchParams();
          params.set('limit', '200');
          const now = Date.now();
          if (filter === 'today') {
            const todayStart = dayStart(now);
            params.set('dayStart', String(todayStart));
            params.set('dayEnd', String(todayStart + 24 * 3600 * 1000));
          } else if (filter === 'week') {
            params.set('dayStart', String(now - 7 * 24 * 3600 * 1000));
          } else if (filter === 'custom' && customRange.start) {
            params.set('dayStart', String(new Date(customRange.start).getTime()));
            if (customRange.end) params.set('dayEnd', String(new Date(customRange.end).getTime() + 24 * 3600 * 1000));
          }
          fetch(`${API_LIST}?${params}`, { cache: 'no-store' })
            .then(r => r.ok ? r.json() : null)
            .then(d => { if (alive && d) { setTasks((d.tasks ?? []).map(toSnake)); setBusy(d.busy); setJournal(d.journal ?? null); } })
            .catch(() => {});
          fetch(API_STATS, { cache: 'no-store' })
            .then(r => r.ok ? r.json() : null)
            .then(d => { if (alive && d) setStats(d); })
            .catch(() => {});
        };
        tick();
        const poll = setInterval(tick, POLL_MS);
        return () => { alive = false; clearInterval(poll); };
      }, [selectedTaskId, filter, customRange]);

      // P1-2（08-task A-3）：筛选切换回顶。定稿写法（讨论书 §2.2 修正 + 深度研究书 §七）：
      // ① 依赖只用 filter 字符串——不依赖 customRange 对象，自定义日期每敲一键生成新
      //    对象，进依赖数组会敲一下抖一下；日期输入不触发回顶。
      // ② 回顶放 filter 变化后的 effect 而非 onClick——setFilter 异步批处理，onClick 里
      //    scrollTo 作用在旧 DOM；effect 在 commit 后跑，作用在新 filter 渲染后的容器上。
      // ③ 7 天卡点击跳筛选（setFilter('custom')）也触发 filter 变化 → 回顶，语义正确。
      // overflow-anchor 保持默认 auto，不显式设置（深度研究书 §六：本任务要稳住别跳，
      // 与宿主 TextPreview 关 none 的方向相反，勿学）。
      React.useEffect(() => {
        listRef.current?.scrollTo({ top: 0 });
      }, [filter]);

      // Group tasks by day for the list (must stay before any conditional return: hooks order).
      const groupedTasks = React.useMemo(() => {
        const groups = new Map();
        for (const task of tasks) {
          const ds = dayStart(task.start_ts);
          if (!groups.has(ds)) groups.set(ds, []);
          groups.get(ds).push(task);
        }
        return [...groups.entries()].sort((a, b) => b[0] - a[0]);
      }, [tasks]);

      // Detail view
      if (selectedTaskId !== null) {
        return h(DetailView, { taskId: selectedTaskId, onBack: () => setSelectedTaskId(null) });
      }

      // P1-2（08-task A-2）：根容器 flex 两段式——头部区固定 + 列表区独立滚动。
      // 宿主依赖注释（防未来改回 vh，执行书 A-2 / 深度研究书 §三）：
      // `height:100%` 依赖宿主给面板一个**有确定高度的 flex 列父级**——安装版
      // dsh 0.2.2-rc.5 是 .mainPanel{flex:1;min-height:0}（AppFrame.module.css），
      // 仓库版旧宿主是 .centerCol 直挂；若宿主把面板父级改成 content 高度，
      // `100%` 失效需重新评估（可能回到视口单位或让宿主补 min-height:0）。
      // **不要改回 `calc(100vh - header)`**——本面板顶边不是视口顶边，vh 基准在
      // 窗口化桌面必然算错（意见书 §3.1）。
      // 顶部留白（拍板 #3）：仅 darwin 加 --dsh-frame-top-clearance；Windows 宿主
      // .frame 已 padding-top 自扣标题栏高（AppFrame.module.css:27-32），面板再加
      // 会双算，故 Windows/Linux 不加（深度研究书 §四）。darwin/Windows 行为待有
      // 对应环境补验（执行书 A-4）。
      const isDarwin = typeof document !== 'undefined'
        && document.documentElement.dataset.platform === 'darwin';
      const rootPadding = isDarwin
        ? { left: 16, right: 16, bottom: 16, paddingTop: 'calc(16px + var(--dsh-frame-top-clearance, 0px))' }
        : 16;

      return h('div', { style: {
        height: '100%',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        padding: rootPadding,
        maxWidth: 760,
      } },
        // ===== 头部区：flex none，永不滚（标题行 + 筛选栏 + 今日统计卡 + 7 天卡，全固定，拍板 #2）=====
        h('div', { style: { flex: 'none' } },
          // Header
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 } },
            h('span', { style: {
              width: 10, height: 10, borderRadius: '50%',
              background: busy ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-state-success-primary)',
            } }),
            h('span', { style: { fontSize: 18, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, 'Ollama 任务监控'),
            h('span', { style: { fontSize: 13, color: 'var(--dsw-alias-label-secondary)' } }, busy ? '推理中' : '空闲'),
          ),

          // Filter bar
          h('div', { style: { display: 'flex', gap: 8, marginBottom: 16, alignItems: 'center', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '筛选:'),
            ...['all', 'today', 'week', 'custom'].map(f => h('button', {
              key: f,
              onClick: () => setFilter(f),
              style: {
                padding: '3px 10px', cursor: 'pointer', fontSize: 12, borderRadius: 6,
                background: filter === f ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-bg-layer-2)',
                color: filter === f ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-primary)',
                border: '1px solid var(--dsw-alias-border-l1)',
              },
            }, f === 'all' ? '全部' : f === 'today' ? '今天' : f === 'week' ? '近7天' : '自定义')),
            filter === 'custom' ? h('span', { style: { display: 'flex', gap: 4, alignItems: 'center' } },
              h('input', {
                type: 'date', value: customRange.start,
                onChange: e => setCustomRange(r => ({ ...r, start: e.target.value })),
                style: { fontSize: 12, padding: '2px 6px' },
              }),
              h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '至'),
              h('input', {
                type: 'date', value: customRange.end,
                onChange: e => setCustomRange(r => ({ ...r, end: e.target.value })),
                style: { fontSize: 12, padding: '2px 6px' },
              }),
            ) : null,
          ),

          // P0-1（02-task §2.3 步骤 2）：journal 断档警示条，header 下方、筛选栏下方
          // 条件渲染（filter bar 上方语义 = 头部区内、统计卡上方）。四分支见
          // journalWarning()；文案红线：只写"监控断档"不写"ollama 中断"。
          // 消失条件：status==='following' 且无断档 → warning 为 null 自动消失
          // （2 个轮询周期 ≈4s 内，验收 3b）。只加警示条，不改卡片/详情渲染。
          (() => {
            const w = journalWarning(journal);
            if (w === null) return null;
            const fg = w.color === 'error'
              ? 'var(--dsw-alias-state-error-primary)'
              : 'var(--dsw-alias-state-warn-primary)';
            return h('div', { style: {
              marginBottom: 16, padding: '8px 12px', borderRadius: 6,
              border: `1px solid ${fg}`, fontSize: 12, color: fg,
              display: 'flex', alignItems: 'center', gap: 8,
            } }, w.text);
          })(),

          // Today stats
          stats ? h('div', { style: { ...S.card, cursor: 'default', marginBottom: 16 } },
            h('div', { style: S.sectionTitle }, '今日统计'),
            h('div', { style: { display: 'flex', gap: 16, flexWrap: 'wrap' } },
              h(StatBlock, { label: '任务数', value: fmtNum(stats.today.taskCount) }),
              h(StatBlock, { label: 'Prompt tokens', value: fmtNum(stats.today.promptTokens) }),
              h(StatBlock, { label: '输出 tokens', value: fmtNum(stats.today.outputTokens) }),
              h(StatBlock, { label: '缓存命中率', value: stats.today.taskCount > 0
                ? ((stats.today.cacheHits / stats.today.taskCount) * 100).toFixed(0) + '%' : '—',
                sub: `命中 ${stats.today.cacheHits} · 未命中 ${stats.today.cacheMisses}` }),
              h(StatBlock, { label: '缓存读取', value: fmtNum(stats.today.cacheReadTokens) + ' tok' }),
            ),
          ) : null,

          // 7-day stats
          stats && stats.days && stats.days.length > 0 ? h('div', { style: { ...S.card, cursor: 'default', marginBottom: 16 } },
            h('div', { style: S.sectionTitle }, '最近 7 天'),
            stats.days.map(day => h('div', {
              key: day.dayStart,
              style: {
                display: 'flex', gap: 12, padding: '6px 0',
                borderBottom: '1px solid var(--dsw-alias-border-l1)',
                fontSize: 12, flexWrap: 'wrap', cursor: 'pointer',
              },
              onClick: () => { setFilter('custom'); setCustomRange({ start: fmtDateInput(day.dayStart), end: fmtDateInput(day.dayStart) }); },
            },
              h('span', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)', minWidth: 60 } }, fmtDate(day.dayStart)),
              h('span', { style: S.label }, `${day.taskCount} 任务`),
              h('span', { style: S.label }, `prompt ${fmtNum(day.promptTokens)}`),
              h('span', { style: S.label }, `输出 ${fmtNum(day.outputTokens)}`),
              h('span', { style: { color: 'var(--dsw-alias-state-success-primary)' } },
                `命中 ${day.taskCount > 0 ? ((day.cacheHits / day.taskCount) * 100).toFixed(0) : 0}%`),
              h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, `未命中 ${day.cacheMisses}`),
              day.truncated > 0 ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, `截断 ${day.truncated}`) : null,
            )),
          ) : null,
        ),

        // ===== 列表区：独立滚动（minHeight:0 必写——flex 子项默认 min-height:auto，
        // 不写会撑破容器不滚，意见书 §3.2）=====
        h('div', { ref: listRef, style: { flex: 1, minHeight: 0, overflowY: 'auto' } },
          // Task list grouped by day
          groupedTasks.length === 0
            ? h('div', { style: { padding: 24, color: 'var(--dsw-alias-label-secondary)', textAlign: 'center' } }, '暂无任务数据')
            : groupedTasks.map(([ds, dayTasks]) => h('div', { key: ds, style: { marginBottom: 16 } },
                h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 8, color: 'var(--dsw-alias-label-primary)' } },
                  `${fmtDate(ds)} (${dayTasks.length})`),
                dayTasks.map(task => h(TaskCard, {
                  key: task.task_id,
                  task,
                  onClick: () => setSelectedTaskId(task.task_id),
                })),
              )),
        ),
      );
    }

    function fmtDateInput(ts) {
      const d = new Date(ts);
      return d.toISOString().slice(0, 10);
    }

    /** The sidebar panel icon. */
    function PanelIcon({ size }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        h('polyline', { points: '22 12 18 12 15 21 9 3 6 12 2 12' }),
      );
    }

    return {
      inject: ['slots', 'locale', 'layout'],
      apply(ctx) {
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
      },
    };
  },
});