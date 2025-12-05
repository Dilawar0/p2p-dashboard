
/* =========================
   Frontend Script (updated)
   - Dark/light removed
   - Backend column keys are converted to readable labels via cleanFeatureLabel()
   - Minimal changes otherwise; existing behavior preserved
   ========================= */

const API_BASE = ""; // same origin (set backend URL if needed)
const el = id => document.getElementById(id);
function setTxt(id, txt){ if(el(id)) el(id).innerText = txt; }
function setHtml(id, html){ if(el(id)) el(id).innerHTML = html; }
function roundTo(val, dp=2){ const n = Number(val || 0); if(isNaN(n)) return Number((0).toFixed(dp)); return Number(n.toFixed(dp)); }
function fmtPctFromScore(score){ return roundTo(score,2) + '%'; }
function fmtPctFromProb(prob){ return roundTo(Number(prob)*100,2) + '%'; }
function fmtCurrency(v){ const n = roundTo(v,2); return n.toLocaleString(undefined, {minimumFractionDigits:2, maximumFractionDigits:2}); }

function setLastUpdated(){
  const d = new Date(); const s = d.toLocaleString();
  setTxt('last-updated','Last updated: ' + s);
  setTxt('footer-updated', s);
}
setLastUpdated();

/* ---------- NEW FUNCTION: FIXES PREDICTED RISK IN LOAN PROFILE PREVIEW ---------- */
function updatePreviewRisk(prob) {
    const pct = prob * 100;
    const badge = document.getElementById("preview-risk");

    let category = "";
    let className = "";

    if (pct < 20) {
        category = "Low";
        className = "badge badge-risk-low px-3 py-2";
    } else if (pct < 50) {
        category = "Medium";
        className = "badge badge-risk-med px-3 py-2";
    } else {
        category = "High";
        className = "badge badge-risk-high px-3 py-2";
    }

    badge.className = className;
    badge.innerText = category;
}

/* ------------- Feature label mapping ------------- */
function renameFeature(name){
  const map = {
    loan_amnt: "Loan Amount",
    funded_amnt: "Funded Amount",
    int_rate: "Interest Rate (%)",
    installment: "Monthly Installment",
    annual_inc: "Annual Income",
    dti: "Debt-to-Income Ratio",
    emp_length: "Employment Length",
    purpose: "Loan Purpose",
    fico_range_high: "FICO Score (High)",
    fico_range_low: "FICO Score (Low)",
    revol_bal: "Revolving Balance",
    revol_util: "Revolving Utilization (%)",
    open_acc: "Open Credit Accounts",
    total_acc: "Total Credit Accounts",
    pub_rec: "Public Records",
    delinq_2yrs: "Delinquencies (2 Yrs)",
    inq_last_6mths: "Credit Inquiries (6 Months)",
    grade: "Loan Grade",
    sub_grade: "Sub-Grade",
    term: "Loan Term",
    home_ownership: "Home Ownership",
    pred_probability: "Predicted Probability",
    pred_label: "Predicted Label",
    risk_score: "Risk Score",
    int_rate_percent: "Interest Rate (%)",
    total_interest_full: "Total Interest (Full)",
    monthly_payment: "Monthly Payment",
    total_paid_until_event: "Total Received Until Event",
    interest_received: "Interest Received",
    interest_lost_vs_full: "Interest Lost (vs Full)",
    principal_remaining_at_event: "Principal Remaining",
    simple_roi: "Simple ROI",
    expected_interest_received: "Expected Interest Received",
    expected_total_received: "Expected Total Received",
    expected_net_return: "Expected Net Return"
  };
  return map[name] || name;
}

function humanizeNameRaw(raw){
  if(!raw || typeof raw !== 'string') return String(raw);
  let s = raw.replace(/%/g, '').replace(/__+/g, '_').trim();
  s = s.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  s = s.replace(/[_\.\-]/g, ' ');
  const acronyms = ['id','roi','pct','avg','atm','csv','api','fio','ssn'];
  s = s.split(/\s+/).map(w=>{
    const lw = w.toLowerCase();
    if(acronyms.includes(lw)) return lw.toUpperCase();
    if(lw === 'amt') return 'Amount';
    if(lw === 'int') return 'Interest';
    if(lw === 'num') return 'Number';
    return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  }).join(' ');
  return s;
}

function cleanFeatureLabel(name){
  if(!name && name !== 0) return '-';
  const raw = String(name).replace(/^["']|["']$/g,'');
  const mapped = renameFeature(raw);
  if(mapped !== raw) return mapped;
  if(/_percent$/.test(raw) || /percent/i.test(raw) || /_pct$/.test(raw) || /pct/i.test(raw)) {
    const base = raw.replace(/_?percent$|_?pct$|pct_/i, '');
    return humanizeNameRaw(base) + ' (%)';
  }
  if(/_amt$|_amount|amount/i.test(raw)){
    return humanizeNameRaw(raw.replace(/_amt$|_amount/i,'')) + ' Amount';
  }
  if(/^f\d+$/.test(raw)) {
    return 'Feature ' + raw.replace(/^f/,'');
  }
  return humanizeNameRaw(raw);
}

/* ---------------- Gauge ---------------- */
function setGauge(percent){
  const arc = el('gauge-arc');
  const label = el('gauge-label');
  const cat = el('gauge-category');
  const interp = el('gauge-interpret');
  if(!arc) return;
  const capped = Math.max(0, Math.min(100, Math.round(percent)));
  const dash = `${capped},100`;
  arc.setAttribute('stroke-dasharray', dash);
  let color = '#0d6efd';
  let category = 'Medium';
  let interpr = 'Moderate risk — monitor and consider mitigation.';
  if(capped < 30){ color = '#16a34a'; category='Low'; interpr='Low expected prepayment risk.'; }
  else if(capped < 70){ color = '#f59e0b'; category='Medium'; interpr='Moderate risk: consider portfolio exposure & scenario stress tests.'; }
  else { color = '#dc2626'; category='High'; interpr='High risk — recommend close monitoring and possible provisioning.'; }
  arc.setAttribute('stroke', color);
  if(label) label.innerText = roundTo(capped,2) + '%';
  if(cat) cat.innerText = 'Risk: ' + category;
  if(interp) interp.innerText = interpr;

  const pb = el('risk-bar');
  if(pb){
    pb.classList.remove('bg-success','bg-warning','bg-danger','bg-primary');
    if(capped < 30) pb.classList.add('bg-success');
    else if(capped < 70) pb.classList.add('bg-warning');
    else pb.classList.add('bg-danger');
  }
}

/* ---------------- Charts ---------------- */
let shapLocalChart = null, simChart = null;
function initCharts(){
  const sctx = el('shap-local-chart') && el('shap-local-chart').getContext ? el('shap-local-chart').getContext('2d') : null;
  if(sctx){
    shapLocalChart = new Chart(sctx, {
      type:'bar',
      data:{ labels:[], datasets:[{label:'SHAP', data:[], borderRadius:6}] },
      options:{
        indexAxis:'y',
        maintainAspectRatio:false,
        responsive:true,
        plugins:{legend:{display:false}},
        scales:{ x: { ticks: { color: getComputedStyle(document.body).getPropertyValue('--muted') } }, y: { ticks: { color: getComputedStyle(document.body).getPropertyValue('--text') } } }
      }
    });
  }
  const simCtx = el('simChart') && el('simChart').getContext ? el('simChart').getContext('2d') : null;
  if(simCtx){
    simChart = new Chart(simCtx, {
      type:'bar',
      data:{ labels:[], datasets:[{label:'Total Received ($)', data:[], backgroundColor:[]}] },
      options:{ maintainAspectRatio:false, responsive:true, plugins:{legend:{display:false}} }
    });
  }
}
initCharts();

/* ---------------- Deterministic fallback score ---------------- */
function deterministicScore(inputs){
  const loan_amnt = Number(inputs.loan_amnt||0);
  const term_num = Number(inputs.term_num||36);
  const int_rate = Number(inputs.int_rate||0);
  const installment = Number(inputs.installment||0);
  const grade = (inputs.grade||'C').toUpperCase();

  const base = 6;
  const w_int = 1.9;
  const w_term_short = 2.0;
  const baseline_term = 36;
  const w_inst_ratio = 85.0;
  const grade_map = {'A':-7,'B':-3,'C':0,'D':6};

  const inst_ratio = (installment / Math.max(1, loan_amnt));
  const term_shortness = Math.max(0, (baseline_term - term_num) / 12.0);
  let raw = base + (w_int * int_rate) + (w_term_short * term_shortness) + (w_inst_ratio * inst_ratio) + (grade_map[grade]||0);
  raw = Math.round(raw);
  const score = Math.max(0, Math.min(100, raw));
  const prob = score/100.0;
  return {probability: prob, risk_score: score, risk_category: score<20 ? 'Low' : (score<60?'Medium':'High')};
}

/* ---------------- Predict & UI update ---------------- */
async function predictAndUpdate(){
  const payload = {};
  ['loan_amnt','term_num','int_rate','installment','grade','sub_grade'].forEach(k=>{
    const n = el(k) || document.querySelector(`[name="${k}"]`);
    if(n) payload[k] = n.value;
  });

  const btn = el('predict-btn');
  if(btn){ btn.disabled = true; btn.innerText = 'Predicting...'; }

  try{
    const res = await fetch(`${API_BASE}/api/predict`, {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload)});
    if(!res.ok) throw new Error('Predict API not ok');
    const j = await res.json();
    if(j.error) throw new Error(j.error);

    const prob = (j.probability !== undefined) ? Number(j.probability) : (Number(j.risk_score||0)/100.0);
    const score = Math.round((j.risk_score !== undefined) ? Number(j.risk_score) : Math.round(prob*100));

    /* ---------- FIX APPLIED HERE ---------- */
    updatePreviewRisk(prob);

    setTxt('prob-text', fmtPctFromScore(score));
    el('risk-bar').style.width = roundTo(score,2) + '%';
    el('risk-bar').innerText = fmtPctFromScore(score);

    setGauge(score);

    setTxt('preview-amount', '$' + fmtCurrency(Number(payload.loan_amnt || 0)));
    setTxt('preview-rate', roundTo(Number(payload.int_rate||0),2) + '%');
    setTxt('preview-grade', payload.grade || '');

    // SHAP local...
    try{
      const sres = await fetch(`${API_BASE}/api/shap_local`, {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload)});
      if(sres.ok){
        const sj = await sres.json();
        if(!sj.error && sj.shap_local){
          const arr = sj.shap_local.slice(0,12);
          const labels = arr.map(x=>cleanFeatureLabel(x.feature));
          const vals = arr.map(x=>roundTo(Number(x.shap),2));
          if(shapLocalChart){ shapLocalChart.data.labels = labels; shapLocalChart.data.datasets[0].data = vals; shapLocalChart.update(); }
          const tbody = el('shap-local-table'); if(tbody){ tbody.innerHTML = ''; arr.forEach(r=>{ const tr = document.createElement('tr'); const prettyFeat = cleanFeatureLabel(r.feature); const valueDisplay = (r.value===null||r.value===undefined) ? '-' : (typeof r.value === 'number' ? fmtCurrency(r.value) : String(r.value)); tr.innerHTML = `<td>${prettyFeat}</td><td>${ valueDisplay }</td><td>${roundTo(r.shap,2)}</td>`; tbody.appendChild(tr); }); }
        }
      }
    }catch(e){ console.warn('shap_local fetch failed', e); }

    // Simulation...
    try{
      const simRes = await fetch(`${API_BASE}/api/simulate`, {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload)});
      if(simRes.ok){
        const sj = await simRes.json();
        if(!sj.error) renderSimulation(sj);
      }
    }catch(e){ console.warn('simulate failed', e); renderSimulationFallback(payload, score); }

  }catch(err){
    console.warn('predict API failed — using deterministic fallback', err);
    const demo = deterministicScore(payload);
    const score = Math.round(demo.risk_score);
    const prob = demo.probability;

    /* ---------- FIX ALSO APPLIED IN FALLBACK ---------- */
    updatePreviewRisk(prob);

    setTxt('prob-text', fmtPctFromScore(score));
    el('risk-bar').style.width = roundTo(score,2) + '%';
    el('risk-bar').innerText = fmtPctFromScore(score);
    setGauge(score);
    renderSimulationFallback(payload, score);
    renderDemoShap(payload);
  } finally {
    if(btn){ btn.disabled = false; btn.innerText = 'Run Prediction & Simulation'; }
  }
}

/* ---------------- Simulation renderers ---------------- */
function renderSimulation(sim){
  if(!sim) return;
  const monthly = sim.monthly_payment !== undefined ? fmtCurrency(sim.monthly_payment) : 'N/A';
  const totalInterest = sim.total_interest_full !== undefined ? fmtCurrency(sim.total_interest_full) : 'N/A';
  const predProb = (sim.pred_probability !== undefined) ? fmtPctFromProb(sim.pred_probability) : 'N/A';
  const htmlSummary = `<div><strong>Monthly payment</strong>: $${monthly}</div>
    <div><strong>Total interest (if on-time)</strong>: $${totalInterest}</div>
    <div class="small text-muted">Predicted probability used: ${ predProb }</div>`;
  setHtml('sim-summary', htmlSummary);

  const detailsEl = el('sim-details');
  if(detailsEl){
    detailsEl.innerHTML = '';
    const keys = ['on_time','early_25pct','early_50pct'];
    keys.forEach(k=>{
      const s = sim.scenarios[k];
      if(!s) return;
      const monthsPaid = s.months_paid || '-';
      const totalPaid = (s.total_paid_until_event !== undefined) ? '$' + fmtCurrency(s.total_paid_until_event) : 'N/A';
      const interestReceived = (s.interest_received !== undefined) ? '$' + fmtCurrency(s.interest_received) : 'N/A';
      const interestLost = (s.interest_lost_vs_full !== undefined) ? '$' + fmtCurrency(s.interest_lost_vs_full) : 'N/A';
      const principalRem = (s.principal_remaining_at_event !== undefined) ? '$' + fmtCurrency(s.principal_remaining_at_event) : 'N/A';
      const readableLabel = (s.label || k).replace(/_/g,' ');
      const box = document.createElement('div');
      box.className = 'border rounded p-2 mb-2 sim-scenario';
      box.innerHTML = `<div class="d-flex justify-content-between"><div><strong>${readableLabel.charAt(0).toUpperCase()+readableLabel.slice(1)}</strong> (${monthsPaid} months)</div><div><strong>${totalPaid}</strong></div></div>
        <div class="small-muted">Interest received: ${interestReceived} · Interest lost vs full: ${interestLost} · Remaining principal: ${principalRem}</div>`;
      detailsEl.appendChild(box);
    });
  }

  if(simChart){
    const labels = [];
    const data = [];
    const bg = [];
    const colMap = {'on_time':'#0d6efd','early_25pct':'#f59e0b','early_50pct':'#dc2626'};
    Object.keys(sim.scenarios).forEach(k=>{
      const s = sim.scenarios[k];
      if(!s) return;
      labels.push(((s.label||k).replace(/_/g,' ')).replace(/\b\w/g, l => l.toUpperCase()));
      data.push(roundTo(Number(s.total_paid_until_event || 0),2));
      bg.push(colMap[k] || '#6c757d');
    });
    simChart.data.labels = labels;
    simChart.data.datasets[0].data = data;
    simChart.data.datasets[0].backgroundColor = bg;
    simChart.update();
  }
}

function renderSimulationFallback(payload, score){
  const loan = Number(payload.loan_amnt||0);
  const term = Number(payload.term_num||36);
  const monthly = Math.round((loan * (Number(payload.int_rate||0)/100)/12) + (loan/Math.max(1,term)));
  const estInterestLoss = Math.round((score/100) * loan * 0.02);
  setHtml('sim-summary', `<div><strong>Monthly payment (est)</strong>: $${fmtCurrency(monthly)}</div><div class="small-muted">Estimated interest impact (demo): $${fmtCurrency(estInterestLoss)}</div>`);
  const detailsEl = el('sim-details');
  if(detailsEl){
    detailsEl.innerHTML = `<div class="border rounded p-2 mb-2 sim-scenario"><strong>Demo Early 50%</strong><div class="small-muted">Estimated interest lost: $${fmtCurrency(estInterestLoss)}</div></div>`;
  }
  if(simChart){
    simChart.data.labels = ['On-time','Early 50%'];
    simChart.data.datasets[0].data = [ roundTo(loan + (monthly*term),2), roundTo(loan + (monthly*Math.floor(term/2)),2) ];
    simChart.data.datasets[0].backgroundColor = ['#0d6efd','#dc2626'];
    simChart.update();
  }
}

/* ---------------- Demo SHAP (fallback) ---------------- */
function renderDemoShap(payload){
  const loan = Number(payload.loan_amnt||0);
  const inst = Number(payload.installment||0);
  const rate = Number(payload.int_rate||0);
  const contribs = [
    {feature:'int_rate', value: roundTo(rate*1.8,2), shap: roundTo(rate*1.8,2)},
    {feature:'installment', value: roundTo((inst/Math.max(1,loan))*120*100,2), shap: roundTo((inst/Math.max(1,loan))*120*100,2)},
    {feature:'term_num', value: roundTo((36 - Number(payload.term_num||36))/12 * -0.2,2), shap: roundTo((36 - Number(payload.term_num||36))/12 * -0.2,2)},
    {feature:'base', value: 5, shap: 5}
  ];
  const labels = contribs.map(c=> cleanFeatureLabel(c.feature) );
  const vals = contribs.map(c=> roundTo(c.shap,2) );
  if(shapLocalChart){ shapLocalChart.data.labels = labels; shapLocalChart.data.datasets[0].data = vals; shapLocalChart.update(); }
  const tbody = el('shap-local-table'); if(tbody){ tbody.innerHTML=''; contribs.forEach(r=>{ const tr=document.createElement('tr'); tr.innerHTML=`<td>${cleanFeatureLabel(r.feature)}</td><td>-</td><td>${roundTo(r.shap,2)}</td>`; tbody.appendChild(tr); }); }
}

/* ---------------- UI wiring ---------------- */

// Predict form
el('predict-form')?.addEventListener('submit', function(e){ e.preventDefault(); predictAndUpdate(); });
el('scenario-run')?.addEventListener('click', function(){
  const sInt = el('scenario-int')?.value, sAmt = el('scenario-amt')?.value;
  if(sInt) (document.querySelector('[name="int_rate"]')||{}).value = sInt;
  if(sAmt) (document.querySelector('[name="loan_amnt"]')||{}).value = sAmt;
  predictAndUpdate();
});

// Batch upload
el('batch-btn')?.addEventListener('click', async ()=>{
  const fileInput = el('csv-file');
  if(!fileInput || !fileInput.files || fileInput.files.length===0){ alert('Please choose a CSV file.'); return; }
  const fd = new FormData(); fd.append('file', fileInput.files[0]);
  const btn = el('batch-btn'); btn.disabled = true; btn.innerText = 'Uploading...';
  try{
    const res = await fetch(`${API_BASE}/api/batch_predict`, {method:'POST', body: fd});
    const j = await res.json();
    if(res.ok && j.download){
      const link = el('download-link'); link.style.display='inline-block'; link.href = j.download; link.innerText = `Download (${j.rows||'rows'})`;
      alert('Batch processed. Download link ready.');
    }else{ alert('Batch failed: ' + (j.error||'unknown')); }
  }catch(e){ alert('Batch upload failed: ' + e.message); }
  finally{ btn.disabled=false; btn.innerText = 'Upload & Predict (Batch)'; }
});

// SHAP global
el('open-global-shap')?.addEventListener('click', async ()=>{
  try{
    const res = await fetch(`${API_BASE}/api/shap_global`);
    if(!res.ok) throw new Error('global shap not available');
    const j = await res.json();
    if(j.url) window.open(j.url, '_blank');
    else alert('Global SHAP not available: ' + (j.error||'unknown'));
  }catch(e){ alert('Global SHAP call failed. ' + e.message); }
});

// Explain button scroll
el('explain-btn')?.addEventListener('click', function(){ el('shap-local-chart')?.scrollIntoView({behavior:'smooth', block:'center'}); });

/* ---------------- Initial UI population ---------------- */
function initialPopulate(){
  const payload = { loan_amnt: el('loan_amnt').value, term_num: el('term_num').value, int_rate: el('int_rate').value, installment: el('installment').value, grade: el('grade').value };
  const demo = deterministicScore(payload);
  const score = Math.round(demo.risk_score);
  const prob = demo.probability;

  /* ---------- FIX APPLIED IN INITIAL STATE TOO ---------- */
  updatePreviewRisk(prob);

  setTxt('prob-text', fmtPctFromScore(score));
  el('risk-bar').style.width = roundTo(score,2) + '%';
  el('risk-bar').innerText = fmtPctFromScore(score);
  setGauge(score);
  renderDemoShap(payload);
  renderSimulationFallback(payload, score);
}
initialPopulate();


