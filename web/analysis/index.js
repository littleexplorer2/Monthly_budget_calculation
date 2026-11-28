/* Filters and charts saved results across months.
 * Dependencies are injected by web/js/app.js.
 */
(function register(registry) {
  'use strict';
  registry.analysis = Object.freeze({
    dependencies: Object.freeze(["feedback","results","shared","state"]),
    create({ feedback: feedbackModule, results: resultsModule, shared: sharedModule, state: stateModule }, service = {}) {
      const { state } = stateModule;

      /* --------------------------------------------------------------------------
       * Line chart of monthly budget totals
       * The x-axis shows months with saved results. The y-axis shows total budgets in CNY.
       * When a region or travel filter is active, it replaces the corresponding legend and markers.
       * ------------------------------------------------------------------------ */
      function monthKeyToLabel(key) {
        return sharedModule.parseDate(key).toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
      }

      function collectAnalysisMonths() {
        const results = resultsModule.loadResultsMap();
        return Object.keys(results).sort().map((key) => {
          const r = results[key];
          if (r && r.stale) return null;
          const total = r && r.summary ? Number(r.summary['总预算(人民币)']) : NaN;
          if (!Number.isFinite(total)) return null;
          const opt = (state.monthsByKey[key] && state.monthsByKey[key].options) || {};
          const regionRaw = r.region || opt.region || (r.summary && r.summary['居住区域']) || 'Mainland';
          const region = regionRaw === 'Overseas' ? 'Overseas' : 'Mainland';
          let includeTravel;
          if (r.includeTravel != null) includeTravel = !!r.includeTravel;
          else if (opt.includeTravel != null) includeTravel = !!opt.includeTravel;
          else includeTravel = false;
          return { key, label: service.monthKeyToLabel(key), amount: total, region, includeTravel };
        }).filter(Boolean);
      }

      function collectAnalysisRangeMonths() {
        const results = resultsModule.loadResultsMap();
        return Object.keys(state.monthsByKey || {})
          .filter((key) => /^\d{4}-(0[1-9]|1[0-2])$/.test(key)
            && state.monthsByKey[key] && typeof state.monthsByKey[key] === 'object')
          .sort()
          .map((key) => {
            const result = results[key];
            const total = result && result.summary
              ? Number(result.summary['总预算(人民币)']) : NaN;
            let status = 'ready';
            if (result && result.stale) status = 'stale';
            else if (!result || !Number.isFinite(total)) status = 'pending';
            return { key, label: service.monthKeyToLabel(key), status };
          });
      }

      function readAnalysisFilters() {
        const regionVals = sharedModule.$$('#analysis-tags-region input:checked').map((el) => el.value);
        const travelVals = sharedModule.$$('#analysis-tags-travel input:checked').map((el) => el.value);
        return {
          from: (sharedModule.$('#analysis-from') && sharedModule.$('#analysis-from').value) || '',
          to: (sharedModule.$('#analysis-to') && sharedModule.$('#analysis-to').value) || '',
          regions: regionVals,
          hideRegionAnno: regionVals.length > 0,
          travels: travelVals.map((v) => v === '1'),
          hideTravelAnno: travelVals.length > 0,
        };
      }

      function analysisRangeStatusLabel(status) {
        if (status === 'stale') return 'Stale';
        if (status === 'pending') return 'Pending';
        return '';
      }

      function renderAnalysisRangePicker(kind, months, selectedKey) {
        const label = sharedModule.$(`[data-analysis-range-label="${kind}"]`);
        const options = sharedModule.$(`[data-analysis-range-options="${kind}"]`);
        const selected = months.find((month) => month.key === selectedKey);
        if (label) {
          label.textContent = selected
            ? `${selected.label}${service.analysisRangeStatusLabel(selected.status)
              ? ` · ${service.analysisRangeStatusLabel(selected.status)}` : ''}`
            : 'No months';
        }
        if (!options) return;
        if (!months.length) {
          options.innerHTML = '<span class="analysis-range-empty">No saved months</span>';
          return;
        }
        options.innerHTML = months.map((month) => {
          const status = service.analysisRangeStatusLabel(month.status);
          return `<button type="button" role="option" aria-selected="${month.key === selectedKey ? 'true' : 'false'}"
            class="analysis-range-option${month.key === selectedKey ? ' is-selected' : ''}"
            data-action="select-analysis-range" data-range-kind="${kind}" data-month="${sharedModule.esc(month.key)}">
            <span>${sharedModule.esc(month.label)}</span>${status ? `<small>${sharedModule.esc(status)}</small>` : ''}
          </button>`;
        }).join('');
      }

      function fillAnalysisRangeSelects(allMonths) {
        const months = (Array.isArray(allMonths) ? allMonths : []).map((value) => (
          typeof value === 'string'
            ? { key: value, label: service.monthKeyToLabel(value), status: 'ready' }
            : value
        )).filter((month) => month && typeof month.key === 'string');
        const allKeys = months.map((month) => month.key);
        const fromInput = sharedModule.$('#analysis-from');
        const toInput = sharedModule.$('#analysis-to');
        if (!fromInput || !toInput) return;
        const prevFrom = fromInput.value;
        const prevTo = toInput.value;
        if (!allKeys.length) {
          fromInput.value = '';
          toInput.value = '';
          service.renderAnalysisRangePicker('from', months, '');
          service.renderAnalysisRangePicker('to', months, '');
          return;
        }
        fromInput.value = allKeys.includes(prevFrom) ? prevFrom : allKeys[0];
        toInput.value = allKeys.includes(prevTo) ? prevTo : allKeys[allKeys.length - 1];
        if (fromInput.value > toInput.value) {
          const tmp = fromInput.value;
          fromInput.value = toInput.value;
          toInput.value = tmp;
        }
        service.renderAnalysisRangePicker('from', months, fromInput.value);
        service.renderAnalysisRangePicker('to', months, toInput.value);
      }

      function selectAnalysisRange(kind, monthKey) {
        if (!['from', 'to'].includes(kind)) return false;
        const months = service.collectAnalysisRangeMonths();
        if (!months.some((month) => month.key === monthKey)) return false;
        const input = sharedModule.$(`#analysis-${kind}`);
        const otherKind = kind === 'from' ? 'to' : 'from';
        const otherInput = sharedModule.$(`#analysis-${otherKind}`);
        if (!input || !otherInput) return false;
        input.value = monthKey;
        if (input.value > otherInput.value && kind === 'from') otherInput.value = input.value;
        if (input.value < otherInput.value && kind === 'to') otherInput.value = input.value;
        const details = sharedModule.$(`details[data-analysis-range="${kind}"]`);
        if (details) details.open = false;
        service.renderAnalysis();
        const trigger = details && details.querySelector('summary');
        if (trigger) trigger.focus();
        return true;
      }

      function handleAnalysisRangeKeydown(event) {
        const options = event.target.closest('.analysis-range-options');
        if (!options) return false;
        const buttons = Array.from(options.querySelectorAll('.analysis-range-option'));
        if (!buttons.length) return false;
        const current = buttons.indexOf(event.target.closest('.analysis-range-option'));
        let next = null;
        if (event.key === 'ArrowDown') next = buttons[Math.min(buttons.length - 1, Math.max(0, current + 1))];
        else if (event.key === 'ArrowUp') next = buttons[Math.max(0, current < 0 ? 0 : current - 1)];
        else if (event.key === 'Home') next = buttons[0];
        else if (event.key === 'End') next = buttons[buttons.length - 1];
        else if (event.key === 'Escape') {
          const details = options.closest('details');
          if (details) {
            details.open = false;
            const trigger = details.querySelector('summary');
            if (trigger) trigger.focus();
          }
          event.preventDefault();
          return true;
        }
        if (!next) return false;
        next.focus();
        next.scrollIntoView({ block: 'nearest' });
        event.preventDefault();
        return true;
      }

      function handleAnalysisRangeToggle(details) {
        if (!details || !details.open) return false;
        sharedModule.$$('details[data-analysis-range]').forEach((candidate) => {
          if (candidate !== details) candidate.open = false;
        });
        const selected = details.querySelector('.analysis-range-option.is-selected')
          || details.querySelector('.analysis-range-option');
        if (selected) selected.scrollIntoView({ block: 'nearest' });
        return true;
      }

      function destroyAnalysisChart() {
        if (state.analysisChart && typeof state.analysisChart.dispose === 'function') {
          state.analysisChart.dispose();
        }
        state.analysisChart = null;
      }

      function resizeAnalysisChart() {
        if (state.analysisChart) state.analysisChart.resize();
      }

      function renderAnalysis() {
        const host = sharedModule.$('#analysis-chart');
        const empty = sharedModule.$('#analysis-empty');
        const legend = sharedModule.$('#analysis-legend');
        if (!host) return;

        const rangeMonths = service.collectAnalysisRangeMonths();
        service.fillAnalysisRangeSelects(rangeMonths);
        const all = service.collectAnalysisMonths();
        const filters = service.readAnalysisFilters();

        let rows = all.filter((m) => {
          if (filters.from && m.key < filters.from) return false;
          if (filters.to && m.key > filters.to) return false;
          if (filters.regions.length && !filters.regions.includes(m.region)) return false;
          if (filters.travels.length && !filters.travels.includes(m.includeTravel)) return false;
          return true;
        });

        const total = rows.reduce((sum, row) => sum + row.amount, 0);
        const countEl = sharedModule.$('#analysis-month-count');
        const totalEl = sharedModule.$('#analysis-month-total');
        const averageEl = sharedModule.$('#analysis-month-average');
        if (countEl) countEl.textContent = String(rows.length);
        if (totalEl) totalEl.textContent = `¥ ${sharedModule.fmtMoney(total)}`;
        if (averageEl) averageEl.textContent = `¥ ${sharedModule.fmtMoney(rows.length ? total / rows.length : 0)}`;
        const showRegion = !filters.hideRegionAnno;
        const showTravel = !filters.hideTravelAnno;

        if (legend) {
          const bits = [];
          if (showRegion) {
            bits.push('<span class="lg-item"><i class="lg-dot" style="background:#00805f"></i>Mainland China</span>');
            bits.push('<span class="lg-item"><i class="lg-dot" style="background:#265fce"></i>Overseas</span>');
          }
          if (showTravel) {
            bits.push('<span class="lg-item"><i class="lg-dot" style="background:#8a9299"></i>Without travel</span>');
            bits.push('<span class="lg-item"><i class="lg-dia"></i>With travel</span>');
          }
          legend.innerHTML = bits.join('');
        }

        if (!rows.length) {
          service.destroyAnalysisChart();
          host.classList.add('is-empty');
          host.style.height = '0px';
          feedbackModule.setElVisible(empty, true);
          if (empty) {
            empty.textContent = all.length
              ? 'No months match these filters. Adjust the date range or tags.'
              : 'Add an itinerary and update the monthly budget to see it here.';
          }
          return;
        }

        feedbackModule.setElVisible(empty, false);
        host.classList.remove('is-empty');
        host.style.height = '';

        const data = rows.map((m) => ({
          value: m.amount,
          itemStyle: { color: showRegion ? (m.region === 'Overseas' ? '#265fce' : '#00805f') : '#00805f' },
          symbol: showTravel ? (m.includeTravel ? 'diamond' : 'circle') : 'circle',
          symbolSize: showTravel && m.includeTravel ? 14 : 9,
        }));

        if (!state.analysisChart) {
          state.analysisChart = echarts.init(host);
        }

        state.analysisChart.setOption({
          tooltip: {
            trigger: 'axis',
            backgroundColor: 'rgba(255, 255, 255, 0.98)',
            borderColor: '#e2e9ed',
            textStyle: { color: '#324c5b' },
            extraCssText: 'box-shadow:0 8px 24px rgba(50,76,91,.14);border-radius:8px;',
            formatter: (params) => {
              const p = params && params[0];
              if (!p) return '';
              const row = rows[p.dataIndex];
              if (!row) return '';
              const tags = [
                row.region === 'Overseas' ? 'Overseas' : 'Mainland China',
                row.includeTravel ? 'With travel' : 'Without travel',
              ];
              return `${row.label}<br/>Total Budget ¥ ${sharedModule.fmtMoney(row.amount)}<br/>${tags.join(' · ')}`;
            },
          },
          grid: { left: 64, right: 28, top: 28, bottom: showRegion || showTravel ? 72 : 48 },
          xAxis: {
            type: 'category',
            data: rows.map((m) => m.key),
            axisLine: { lineStyle: { color: '#c8d4db' } },
            axisTick: { lineStyle: { color: '#c8d4db' } },
            axisLabel: {
              interval: 0,
              hideOverlap: true,
              color: '#5a6f7c',
              formatter: (value) => service.monthKeyToLabel(value),
            },
          },
          yAxis: {
            type: 'value',
            name: 'Total Budget (CNY)',
            nameTextStyle: { color: '#5a6f7c' },
            splitLine: { lineStyle: { color: '#edf2f5' } },
            axisLabel: {
              color: '#5a6f7c',
              formatter: (v) => (v >= 10000 ? `${(v / 1000).toFixed(1)}k` : String(v)),
            },
          },
          series: [{
            name: 'Total Budget',
            type: 'line',
            smooth: true,
            showSymbol: true,
            symbol: 'circle',
            lineStyle: { width: 3, color: '#00805f' },
            data,
          }],
        }, true);
      }

      Object.assign(service, {
        monthKeyToLabel,
        collectAnalysisMonths,
        collectAnalysisRangeMonths,
        readAnalysisFilters,
        analysisRangeStatusLabel,
        renderAnalysisRangePicker,
        fillAnalysisRangeSelects,
        selectAnalysisRange,
        handleAnalysisRangeKeydown,
        handleAnalysisRangeToggle,
        destroyAnalysisChart,
        resizeAnalysisChart,
        renderAnalysis,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
