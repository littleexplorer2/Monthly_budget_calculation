/* v2 数据管理、显式删除/清空与用户发起的仓库上传。 */
(function register(registry) {
  'use strict';
  registry.data = Object.freeze({
    dependencies: Object.freeze(["analysis","annual","assets","http","calendar","feedback","itinerary","monthly","persistence","results","shared","standards","standardsView","state","subscriptions","travel"]),
    create({ analysis, annual, assets, http, calendar, feedback, itinerary, monthly, persistence, results, shared, standards, standardsView, state: stateModule, subscriptions, travel }, service = {}) {
      const { state } = stateModule;
      let currentBackupToken = null;
      const hasItinerary = (m) => Object.values(state.monthsByKey[m]?.itinerary || {}).some((r) => Array.isArray(r) && r.length);
      async function openDataManager() {
        feedback.setElVisible(shared.$('#data-modal'), true);
        const listBox = shared.$('#data-modal-list');
        if (listBox) listBox.innerHTML = '<p class="empty">正在读取已保存数据…</p>';
        const months = new Set(Object.keys(state.monthsByKey || {}));
        let rateMonths = [], backups = [], retention = null;
        try { rateMonths = (await http.api('/api/data/rates', { timeout: 10000 }))?.months || []; rateMonths.forEach((m) => months.add(m)); } catch (_) {}
        try {
          const cat = await http.api('/api/backups', { timeout: 10000 });
          backups = Array.isArray(cat?.backups) ? cat.backups : []; retention = cat?.retention || null; currentBackupToken = cat?.currentToken || null;
        } catch (_) { currentBackupToken = null; }
        const annualYears = Array.from(new Set([...Object.keys(state.annualBudgetsByYear || {}), ...Object.keys(state.annualResultsByYear || {})])).sort();
        const assetPortfolio = state.assetPortfoliosById?.current, list = Array.from(months).sort();
        if (!listBox) return;
        if (!list.length && !annualYears.length && !assetPortfolio && !backups.length) { listBox.innerHTML = '<p class="empty">暂无已保存的数据</p>'; return; }
        const retNote = retention?.cleanupPending
          ? '<p class="footnote is-warning">最新完整备份已保留；另有无法自动删除的旧、损坏或未知目录，请查看下列状态。</p>'
          : (backups.length ? '<p class="footnote">稳定状态自动只保留最新一份完整备份。</p>' : '');
        const backupHtml = `<div class="data-section-title">最新完整备份</div>${retNote}${backups.length ? backups.map((b) => {
          const sum = b.restorable ? `${b.monthCount || 0} 个月 · ${b.reason || '未注明原因'} · 恢复时验真`
            : (b.kind === 'legacy-v1' ? `旧版 v1 · 仅供人工回滚 · ${b.reason || '未注明原因'}` : `不可恢复 · ${b.error || '清单损坏或属于未知存储格式'}`);
          const act = b.restorable ? `<button class="link" data-action="restore-backup" data-backup-id="${shared.esc(b.id)}">恢复此备份</button>` : '';
          return `<div class="data-row data-backup-row" data-backup-id="${shared.esc(b.id)}"><span class="data-month">${shared.esc(b.createdAt ? String(b.createdAt).replace('T', ' ') : '时间未知')}</span><span class="data-tags"><i class="tag">${shared.esc(sum)}</i></span>${act}</div>`;
        }).join('') : '<p class="empty data-backup-empty">暂无可用备份</p>'}`;
        const assetHtml = assetPortfolio ? `<div class="data-row" data-portfolio="current"><span class="data-month">资产管理</span><span class="data-tags"><i class="tag">${Array.isArray(assetPortfolio.items) ? assetPortfolio.items.length : 0} 个资产条目</i><i class="tag">计算基数</i></span><span class="data-mark">当前资产</span></div>` : '';
        const annualHtml = annualYears.map((y) => {
          const tags = [...(state.annualBudgetsByYear[y] ? ['全年金额'] : []), ...(state.annualResultsByYear[y] ? [state.annualResultsByYear[y].stale ? '全年结果待重算' : '全年结果'] : [])];
          return `<div class="data-row" data-year="${shared.esc(y)}"><span class="data-month">${shared.esc(y)} 年</span><span class="data-tags">${tags.map((t) => `<i class="tag">${shared.esc(t)}</i>`).join('')}</span><span class="data-mark">全年预算</span></div>`;
        }).join('');
        const monthlyHtml = list.map((m) => {
          const e = state.monthsByKey[m];
          const tags = [...(hasItinerary(m) ? ['行程'] : []), ...(e ? ['计算选项', '标准快照'] : []), ...(e?.result ? [e.result.stale ? '结果待重算' : '计算结果'] : []), ...(e?.subscriptions?.items?.length ? ['订阅项目'] : []), ...(rateMonths.includes(m) ? ['汇率数据'] : [])];
          return `<div class="data-row" data-month="${shared.esc(m)}"><span class="data-month">${shared.esc(m)}</span><span class="data-tags">${tags.map((t) => `<i class="tag">${shared.esc(t)}</i>`).join('')}</span>${m === monthly.monthKey() ? '<span class="data-mark">（当前月）</span>' : ''}${e ? `<button class="link danger" data-action="del-month" data-month="${shared.esc(m)}">删除该月</button>` : ''}</div>`;
        }).join('');
        const curHtml = assetHtml + annualHtml + monthlyHtml;
        listBox.innerHTML = `${curHtml ? '<div class="data-section-title">当前权威数据</div>' + curHtml : ''}${backupHtml}`;
      }
      const closeDataManager = () => feedback.setElVisible(shared.$('#data-modal'), false);
      async function uploadAllData() {
        if (!window.confirm('确定保存并上传权威用户数据吗？\n\n将上传 global.json、months/*.json 与 defaults.json；不会上传汇率缓存或本机迁移归档。')) return;
        const btn = shared.$('#btn-data-upload'); if (btn) btn.disabled = true;
        feedback.setLoading(true, '正在保存并上传预算数据…');
        try {
          if (!(await persistence.persist('now'))) throw new Error('本地实体尚未可靠保存');
          shared.setText('#data-upload-status', '本地数据已保存，正在提交并推送…');
          const res = await http.api('/api/data/upload', { method: 'POST', body: { user_confirmed: true }, timeout: 180000 });
          const msg = `${res.message}（${res.remote}/${res.branch}，${res.commit}）`;
          shared.setText('#data-upload-status', msg); feedback.toast(msg, 'success');
        } catch (err) {
          const msg = `上传失败：${err.message}`; shared.setText('#data-upload-status', msg); feedback.toast(msg, 'error');
        } finally { feedback.setLoading(false); if (btn) btn.disabled = false; }
      }
      async function restoreBackup(backupId) {
        if (!currentBackupToken) { feedback.toast('无法取得当前数据令牌，请重新打开数据管理后再试', 'error'); return; }
        if (!window.confirm('确定用这个不可变备份替换当前全部月份、年度、资产与默认配置吗？\n\n当前有效数据会先建立新的恢复前备份；尚未保存的页面修改会被放弃。恢复后页面将重新加载。')) return;
        feedback.setLoading(true, '正在校验并恢复备份…');
        try {
          const res = await http.api('/api/backups/restore', { method: 'POST', body: { backup_id: backupId, base_token: currentBackupToken, user_confirmed: true }, timeout: 30000 });
          feedback.toast(`已恢复 ${res.months || 0} 个月份，正在重新加载`, 'success'); window.location.reload();
        } catch (err) {
          feedback.toast(`恢复失败：${err.message}；当前权威数据未被替换`, 'error'); await service.openDataManager();
        } finally { feedback.setLoading(false); }
      }
      function resetCurrentMonthView() {
        monthly.applyMonthOptions(monthly.monthKey()); monthly.syncOptionsUI();
        standards.resetStandardsToDefault(); state.customLocations = []; state.customCurrencies = {};
        subscriptions.syncCurrentMonth(); state.calcResult = results.loadResultForMonth(monthly.monthKey());
        standardsView.renderStandards(); subscriptions.render(); calendar.renderLocChips(); travel.renderTravelPicker();
        if (state.calcResult) results.renderResult(); else results.clearResult();
        calendar.renderCalendar(); itinerary.renderItinerary();
      }
      async function deleteMonthData(month) {
        if (!state.monthsByKey[month] || !window.confirm(`确定删除 ${month} 的完整月份实体吗？删除前服务端会通过修订号确认没有并发修改。`)) return;
        try { await persistence.deleteMonth(month); }
        catch (err) { feedback.toast(`删除 ${month} 失败：${err.message}`, 'error'); return; }
        let ratesOk = true;
        try { await http.api('/api/data/rates/delete', { method: 'POST', body: { months: [month] }, timeout: 10000 }); } catch (_) { ratesOk = false; }
        if (month === monthly.monthKey()) resetCurrentMonthView();
        await service.openDataManager();
        feedback.toast(ratesOk ? `已删除 ${month} 的完整月份实体` : `${month} 已删除，但汇率缓存删除失败`, ratesOk ? 'success' : 'warn');
      }
      async function clearAllData() {
        if (!window.confirm('确定清空所有保存的数据吗？服务端会先创建不可变备份，再原子移除全部月份、年度与资产状态。')) return;
        try { clearTimeout(persistence.runtime.persistTimer); await persistence.clearAll(); }
        catch (err) { feedback.toast(`清空失败：${err.message}；服务器与页面数据均未改动`, 'error'); return; }
        let ratesErr = null;
        try {
          const months = (await http.api('/api/data/rates', { timeout: 10000 }))?.months || [];
          if (months.length) await http.api('/api/data/rates/delete', { method: 'POST', body: { months }, timeout: 15000 });
        } catch (err) { ratesErr = err; }
        resetCurrentMonthView(); assets.render(); annual.renderAnnualBudget(); analysis.renderAnalysis(); closeDataManager();
        feedback.toast(ratesErr ? `权威状态已清空，但汇率缓存删除失败：${ratesErr.message}` : '已备份并清空全部保存数据', ratesErr ? 'warn' : 'success');
      }
      return Object.assign(service, { openDataManager, closeDataManager, uploadAllData, restoreBackup, deleteMonthData, clearAllData });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
