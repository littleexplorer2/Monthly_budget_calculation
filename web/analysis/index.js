/* 跨月已保存结果的筛选和图表展示。 */
(function register(registry) {
  'use strict';
  registry.analysis = Object.freeze({
    dependencies: Object.freeze(["feedback","results","shared","state"]),
    create({ feedback, results, shared, state: stateModule }, service = {}) {
      const { state } = stateModule;
      const monthKeyToLabel = (k) => { const [y, m] = String(k).split('-'); return `${y}年${m}月`; };
      const statusLabel = (s) => (s === 'stale' ? '结果过期' : s === 'pending' ? '待计算' : '');
      function collectAnalysisMonths() {
        const map = results.loadResultsMap();
        return Object.keys(map).sort().map((key) => {
          const r = map[key];
          if (!r || r.stale) return null;
          const total = r?.summary ? Number(r.summary['总预算(人民币)']) : NaN;
          if (!Number.isFinite(total)) return null;
          const opt = state.monthsByKey[key]?.options || {};
          const region = (r.region || opt.region || r.summary?.['居住区域']) === 'Overseas' ? 'Overseas' : 'Mainland';
          const includeTravel = r.includeTravel != null ? !!r.includeTravel : !!(opt.includeTravel);
          return { key, label: monthKeyToLabel(key), amount: total, region, includeTravel };
        }).filter(Boolean);
      }
      function collectAnalysisRangeMonths() {
        const map = results.loadResultsMap();
        return Object.keys(state.monthsByKey || {})
          .filter((k) => /^\d{4}-(0[1-9]|1[0-2])$/.test(k) && state.monthsByKey[k] && typeof state.monthsByKey[k] === 'object')
          .sort().map((key) => {
            const r = map[key], total = r?.summary ? Number(r.summary['总预算(人民币)']) : NaN;
            const status = r?.stale ? 'stale' : (!r || !Number.isFinite(total) ? 'pending' : 'ready');
            return { key, label: monthKeyToLabel(key), status };
          });
      }
      function renderAnalysisRangePicker(kind, months, selectedKey) {
        const label = shared.$(`[data-analysis-range-label="${kind}"]`), opts = shared.$(`[data-analysis-range-options="${kind}"]`);
        const sel = months.find((m) => m.key === selectedKey);
        if (label) label.textContent = sel ? `${sel.label}${statusLabel(sel.status) ? ` · ${statusLabel(sel.status)}` : ''}` : '暂无月份';
        if (!opts) return;
        opts.innerHTML = months.length ? months.map((m) => {
          const st = statusLabel(m.status);
          return `<button type="button" role="option" aria-selected="${m.key === selectedKey ? 'true' : 'false'}" class="analysis-range-option${m.key === selectedKey ? ' is-selected' : ''}" data-action="select-analysis-range" data-range-kind="${kind}" data-month="${shared.esc(m.key)}"><span>${shared.esc(m.label)}</span>${st ? `<small>${shared.esc(st)}</small>` : ''}</button>`;
        }).join('') : '<span class="analysis-range-empty">暂无已保存月份</span>';
      }
      function fillAnalysisRangeSelects(allMonths) {
        const months = (Array.isArray(allMonths) ? allMonths : []).map((v) => (typeof v === 'string' ? { key: v, label: monthKeyToLabel(v), status: 'ready' } : v)).filter((m) => typeof m?.key === 'string');
        const keys = months.map((m) => m.key), fromIn = shared.$('#analysis-from'), toIn = shared.$('#analysis-to');
        if (!fromIn || !toIn) return;
        if (!keys.length) { fromIn.value = toIn.value = ''; renderAnalysisRangePicker('from', months, ''); renderAnalysisRangePicker('to', months, ''); return; }
        fromIn.value = keys.includes(fromIn.value) ? fromIn.value : keys[0];
        toIn.value = keys.includes(toIn.value) ? toIn.value : keys[keys.length - 1];
        if (fromIn.value > toIn.value) [fromIn.value, toIn.value] = [toIn.value, fromIn.value];
        renderAnalysisRangePicker('from', months, fromIn.value); renderAnalysisRangePicker('to', months, toIn.value);
      }
      function selectAnalysisRange(kind, monthKey) {
        if (!['from', 'to'].includes(kind) || !service.collectAnalysisRangeMonths().some((m) => m.key === monthKey)) return false;
        const input = shared.$(`#analysis-${kind}`), other = shared.$(`#analysis-${kind === 'from' ? 'to' : 'from'}`);
        if (!input || !other) return false;
        input.value = monthKey;
        if ((kind === 'from' && input.value > other.value) || (kind === 'to' && input.value < other.value)) other.value = input.value;
        const details = shared.$(`details[data-analysis-range="${kind}"]`);
        if (details) details.open = false;
        service.renderAnalysis();
        details?.querySelector('summary')?.focus();
        return true;
      }
      function handleAnalysisRangeKeydown(event) {
        const options = event.target.closest('.analysis-range-options');
        if (!options) return false;
        const btns = Array.from(options.querySelectorAll('.analysis-range-option'));
        if (!btns.length) return false;
        const cur = btns.indexOf(event.target.closest('.analysis-range-option'));
        if (event.key === 'Escape') {
          const d = options.closest('details');
          if (d) { d.open = false; d.querySelector('summary')?.focus(); }
          event.preventDefault(); return true;
        }
        const idxMap = { ArrowDown: Math.min(btns.length - 1, Math.max(0, cur + 1)), ArrowUp: Math.max(0, cur < 0 ? 0 : cur - 1), Home: 0, End: btns.length - 1 };
        if (!(event.key in idxMap)) return false;
        const next = btns[idxMap[event.key]];
        next.focus(); next.scrollIntoView({ block: 'nearest' }); event.preventDefault(); return true;
      }
      function handleAnalysisRangeToggle(details) {
        if (!details?.open) return false;
        shared.$$('details[data-analysis-range]').forEach((c) => { if (c !== details) c.open = false; });
        (details.querySelector('.analysis-range-option.is-selected') || details.querySelector('.analysis-range-option'))?.scrollIntoView({ block: 'nearest' });
        return true;
      }
      function destroyAnalysisChart() { state.analysisChart?.dispose?.(); state.analysisChart = null; }
      const resizeAnalysisChart = () => { if (state.analysisChart) state.analysisChart.resize(); };
      function renderAnalysis() {
        const host = shared.$('#analysis-chart'), empty = shared.$('#analysis-empty'), legend = shared.$('#analysis-legend');
        if (!host) return;
        fillAnalysisRangeSelects(service.collectAnalysisRangeMonths());
        const all = service.collectAnalysisMonths();
        const regions = shared.$$('#analysis-tags-region input:checked').map((e) => e.value);
        const travels = shared.$$('#analysis-tags-travel input:checked').map((e) => e.value === '1');
        const from = shared.$('#analysis-from')?.value || '', to = shared.$('#analysis-to')?.value || '';
        const rows = all.filter((m) => (!from || m.key >= from) && (!to || m.key <= to) && (!regions.length || regions.includes(m.region)) && (!travels.length || travels.includes(m.includeTravel)));
        const total = rows.reduce((s, r) => s + r.amount, 0);
        shared.setText('#analysis-month-count', String(rows.length));
        shared.setText('#analysis-month-total', `¥ ${shared.fmtMoney(total)}`);
        shared.setText('#analysis-month-average', `¥ ${shared.fmtMoney(rows.length ? total / rows.length : 0)}`);
        const showReg = !regions.length, showTrv = !travels.length;
        if (legend) legend.innerHTML = [
          ...(showReg ? ['<span class="lg-item"><i class="lg-dot" style="background:#00805f"></i>内地</span>', '<span class="lg-item"><i class="lg-dot" style="background:#265fce"></i>境外</span>'] : []),
          ...(showTrv ? ['<span class="lg-item"><i class="lg-dot" style="background:#8a9299"></i>不含旅居</span>', '<span class="lg-item"><i class="lg-dia"></i>含旅居</span>'] : []),
        ].join('');
        if (!rows.length) {
          destroyAnalysisChart(); host.classList.add('is-empty'); host.style.height = '0px'; feedback.setElVisible(empty, true);
          if (empty) empty.textContent = all.length ? '当前时间段或标签下没有月份。请调整筛选后再试。' : '还没有可绘制的月份。请先在各月添加行程并更新预算，本页会自动读取已保存结果。';
          return;
        }
        feedback.setElVisible(empty, false); host.classList.remove('is-empty'); host.style.height = '';
        if (!state.analysisChart) state.analysisChart = echarts.init(host);
        state.analysisChart.setOption({
          tooltip: {
            trigger: 'axis', backgroundColor: 'rgba(255, 255, 255, 0.98)', borderColor: '#e2e9ed', textStyle: { color: '#324c5b' },
            extraCssText: 'box-shadow:0 8px 24px rgba(50,76,91,.14);border-radius:8px;',
            formatter: (ps) => { const r = rows[ps?.[0]?.dataIndex]; return r ? `${r.label}<br/>总预算 ¥ ${shared.fmtMoney(r.amount)}<br/>${r.region === 'Overseas' ? '境外' : '内地'} · ${r.includeTravel ? '含旅居' : '不含旅居'}` : ''; },
          },
          grid: { left: 64, right: 28, top: 28, bottom: showReg || showTrv ? 72 : 48 },
          xAxis: { type: 'category', data: rows.map((m) => m.key), axisLine: { lineStyle: { color: '#c8d4db' } }, axisTick: { lineStyle: { color: '#c8d4db' } }, axisLabel: { interval: 0, hideOverlap: true, color: '#5a6f7c', formatter: monthKeyToLabel } },
          yAxis: { type: 'value', name: '总预算（人民币）', nameTextStyle: { color: '#5a6f7c' }, splitLine: { lineStyle: { color: '#edf2f5' } }, axisLabel: { color: '#5a6f7c', formatter: (v) => (v >= 10000 ? `${(v / 10000).toFixed(1)}万` : String(v)) } },
          series: [{ name: '总预算', type: 'line', smooth: true, showSymbol: true, symbol: 'circle', lineStyle: { width: 3, color: '#00805f' },
            data: rows.map((m) => ({ value: m.amount, itemStyle: { color: showReg && m.region === 'Overseas' ? '#265fce' : '#00805f' }, symbol: showTrv && m.includeTravel ? 'diamond' : 'circle', symbolSize: showTrv && m.includeTravel ? 14 : 9 })) }],
        }, true);
      }
      return Object.assign(service, {
        monthKeyToLabel, collectAnalysisMonths, collectAnalysisRangeMonths, fillAnalysisRangeSelects,
        selectAnalysisRange, handleAnalysisRangeKeydown, handleAnalysisRangeToggle,
        destroyAnalysisChart, resizeAnalysisChart, renderAnalysis,
      });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
