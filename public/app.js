const ports = [
  { key: 'left-rear', label: '左後' },
  { key: 'left-front', label: '左前' },
  { key: 'right-front', label: '右前' },
  { key: 'right-rear', label: '右後' }
];
const storageKey = 'pump-v087';
const elevations = [-30, -20, -10, 0, 10, 20, 30];
const pressurePerMetre = 0.00980665;
const suctionHeights = Array.from({ length: 21 }, (_, index) => index / 2);
const defaultSuctionDiameter = 75;
const seasonalWaterTemperatures = [5, 5, 10, 10, 15, 15, 20, 25, 20, 15, 10, 5];
const seasonalWaterTemperature = seasonalWaterTemperatures[new Date().getMonth()];
const equipmentTypes = {
  50: '50 mmホース', 65: '65 mmホース'
};
// Developer-maintained reference working pressures, not rupture or proof-test pressures.
const hosePressureReference = 1.3;
const defaultEquipmentLimits = {
  50: hosePressureReference, 65: hosePressureReference
};
const preferencesKey = 'pump-operation-preferences';
function validLocation(point) {
  return Number.isFinite(point?.lat) && Math.abs(point.lat) <= 85.05
    && Number.isFinite(point?.lon) && Math.abs(point.lon) <= 180;
}
function locationLabel(point) {
  if (!validLocation(point)) return '地点未設定';
  const name = point.name || point.lat.toFixed(4) + ', ' + point.lon.toFixed(4);
  return Number.isFinite(point.elevation) ? name + '（標高 ' + point.elevation + ' m）' : name;
}
function readPreferences() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(preferencesKey)); } catch {}
  const equipmentLimits = { ...defaultEquipmentLimits };
  for (const key of Object.keys(equipmentLimits)) {
    const limit = saved?.equipmentLimits?.[key];
    if (Number.isFinite(limit) && limit > 0) equipmentLimits[key] = limit;
  }
  return { equipmentLimits, suctionDiameter: saved?.suctionDiameter > 0 ? saved.suctionDiameter : defaultSuctionDiameter, location: validLocation(saved?.location) ? saved.location : null };
}

let preferences = readPreferences();
function persistPreferences() {
  try {
    localStorage.setItem(preferencesKey, JSON.stringify(preferences));
    return true;
  } catch {
    return false;
  }
}

const nozzleFlowValue = flow => String(Math.round(flow));
const nozzleFlowText = flow => nozzleFlowValue(flow) + ' L/min';

const quadraRanges = [110, 230, 360, 470];
// NH-50QF nominal dial flow is specified at 0.70 MPa. Other pressures remain estimates.
const quadraFlowReferencePressure = 0.7;
const quadraFlowNote = 'NH-50QF：0.70 MPaでレンジ表示流量。その他の圧力では流量は概算';

const emptyBranch = () => ({ active: false, stopped: false, diam: 50, count: null, nozzle: null, setting: null, elevation: 0 });
const emptyLine = () => ({ active: false, diam: 65, count: null, fork: null, branches: [emptyBranch(), emptyBranch()] });
function migrateElevations(lines, legacyElevation) {
  const value = Number(legacyElevation);
  const elevation = elevations.includes(value) ? value : 0;
  return lines.map(line => ({
    ...line,
    branches: line.branches.map(branch => ({
      ...branch,
      elevation: branch.active && branch.setting ? elevation : 0
    }))
  }));
}
function load() {
  const initial = { flipped: false, lines: ports.map(emptyLine) };
  try {
    const current = JSON.parse(localStorage.getItem(storageKey));
    if (current?.lines?.length === ports.length) {
      delete current.fixedPressure;
      delete current.fixedPressureModel;
      return current;
    }
    const previous = JSON.parse(localStorage.getItem('pump-v085'));
    if (previous?.lines?.length === ports.length) {
      return { flipped: Boolean(previous.flipped), lines: migrateElevations(previous.lines, previous.backpressure) };
    }
    const legacy = JSON.parse(localStorage.getItem('pump-v083') || localStorage.getItem('pump-v08'));
    if (!legacy) return initial;
    for (const [index, line] of (legacy.lines || []).slice(0, 2).entries()) {
      if (!line.active || !line.count || !line.branches?.[0]?.setting) continue;
      initial.lines[index + 2] = {
        ...emptyLine(), ...line,
        branches: line.branches.map(branch => ({ ...branch, stopped: Boolean(line.stopped || branch.stopped) }))
      };
    }
    initial.lines = migrateElevations(initial.lines, legacy.backpressure);
  } catch {}
  return initial;
}

const data = load();
let adjustedPressure = 0;
let manualPressure = null;
const manualPressureMax = 1.6;
let beforeNozzleStop = new Map();
let valveSelection = null;
let valvePointer = null;
let ctx = null, step = 0, partialDiameter = null, partialFlow = null;
const $ = id => document.getElementById(id);
function save(previousOutputs = new Map()) {
  beforeNozzleStop = previousOutputs;
  try { localStorage.setItem(storageKey, JSON.stringify(data)); } catch {}
  render();
}
function smoothNozzle(diameter, value, mode = 'flow') {
  if (!(diameter > 0 && value > 0)) return null;
  const area = Math.PI * (diameter / 1000) ** 2 / 4;
  const effectiveArea = 0.95 * area;
  const velocity = mode === 'pressure' ? Math.sqrt(2 * value * 1000) : value / (60000 * effectiveArea);
  const flow = mode === 'pressure' ? velocity * effectiveArea * 60000 : value;
  const pressure = mode === 'pressure' ? value : velocity ** 2 / 2000;
  return { q: flow, p: pressure, force: flow / 60000 * 1000 * velocity };
}

function qNozzle(branch) {
  if (!branch.nozzle || !branch.setting) return null;
  const [size, value] = branch.setting.split('/').map(Number);
  if (branch.nozzle === 'ダブコン') return smoothNozzle(size, value, branch.smoothMode);
  if (!(size > 0 && value > 0)) return null;
  return { q: size * Math.sqrt(value / quadraFlowReferencePressure), p: value, force: null };
}
function hoseLoss(diameter, count, flowLitresPerMinute) {
  const coefficient = { 65: 0.136, 50: 0.361 }[diameter];
  if (!Number.isFinite(coefficient) || !(count >= 0 && flowLitresPerMinute >= 0)) return 0;
  // The coefficients give MPa for 20 m hoses with flow in m³/min.
  const flowCubicMetresPerMinute = flowLitresPerMinute / 1000;
  return coefficient * count * flowCubicMetresPerMinute ** 2;
}

const nozzleDiameters = [10, 13, 15, 19, 23, 26];
const reactionReference = 200;
const smoothTwoPersonReactionReference = 300;
const smoothPressures = Array.from({ length: 11 }, (_, index) => (20 + 5 * index) / 100);
const smoothFlowCandidates = Array.from({ length: 21 }, (_, index) => 100 + 50 * index);
const lowFlowFraction = 0.8;
const pressureText = p => p.toFixed(3) + ' MPa';
const flowText = q => Math.round(q) + ' L/min';
const estimatedPressureText = p => p.toFixed(1) + ' MPa';
const roundEstimatedFlow = q => Math.round(q / 10) * 10;
const estimatedFlowText = q => roundEstimatedFlow(q) + ' L/min';

function nozzleName(index, branchIndex, fork) {
  return ports[index].label + '・筒先' + (fork ? (branchIndex ? ' B' : ' A') : '');
}

function valveOpening(value) {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 100;
}

function valveLoss(diameter, opening) {
  if (opening === 0 || opening === 100) return 0;
  // Approximate effective area for a quarter-turn ball valve. The extra loss
  // is relative to full opening so existing full-open results are preserved.
  const area = Math.PI * (diameter / 2000) ** 2;
  const fraction = (opening / 100) ** 1.7;
  const fullOpenCoefficient = 1000 / (2 * 1e6 * (60000 * area) ** 2);
  return fullOpenCoefficient * (1 / fraction ** 2 - 1);
}

function calculate(configuredLines = data.lines, ignoreValves = false) {
  const paths = [];
  const lines = [];
  let missing = false;
  configuredLines.forEach((line, index) => {
    if (!line.active) return;
    const outlets = [];
    const opening = ignoreValves ? 100 : valveOpening(line.valveOpening);
    const branches = line.fork ? line.branches : line.branches.slice(0, 1);
    branches.forEach((branch, branchIndex) => {
      if (!branch.active || branch.stopped) return;
      const target = qNozzle(branch);
      if (!Number.isSafeInteger(line.count) || line.count < 1 || line.fork === null ||
          !target || (line.fork && !(branch.count > 0))) {
        missing = true;
        return;
      }
      const branchOpening = ignoreValves || !line.fork ? 100 : valveOpening(branch.valveOpening);
      const entry = {
        closed: opening === 0 || branchOpening === 0,
        valveCoefficient: valveLoss(branch.diam, branchOpening),
        id: paths.length, index, branchIndex, branch, target,
        name: nozzleName(index, branchIndex, line.fork),
        elevation: (branch.elevation ?? 0) * pressurePerMetre,
        nozzleCoefficient: target.p / target.q ** 2,
        reactionCoefficient: target.force === null ? null : target.force / target.q ** 2,
        hoseCoefficient: line.fork ? hoseLoss(branch.diam, branch.count, 1) : 0
      };
      paths.push(entry);
      outlets.push(entry);
    });
    if (outlets.length) lines.push({
      outlets, loss: hoseLoss(line.diam, line.count, 1), valveCoefficient: valveLoss(line.diam, opening),
      closed: opening === 0, fitting: line.fork ? 0.02 : 0,
      fork: line.fork, index, name: ports[index].label, diameter: line.diam
    });
  });
  if (missing || !paths.length) return { ok: !missing, paths: [] };

  const flowing = paths.filter(path => !path.closed);
  const reference = flowing.length ? pressureReference(lines, flowing) : null;
  return { ok: true, paths, lines, reference };
}

function outletFlow(path, head) {
  if (path.closed) return 0;
  return Math.sqrt(Math.max(0, head - path.elevation) / (path.nozzleCoefficient + path.hoseCoefficient + path.valveCoefficient));
}

function requiredPressure(lines, reference) {
  const line = lines.find(item => item.outlets.some(path => path.id === reference.id));
  const selected = line.outlets.find(path => path.id === reference.id);
  const head = selected.elevation + (selected.nozzleCoefficient + selected.hoseCoefficient + selected.valveCoefficient) * selected.target.q ** 2;
  const total = line.outlets.reduce((sum, path) =>
    sum + outletFlow(path, head), 0);
  return head + line.fitting + (line.loss + line.valveCoefficient) * total ** 2;
}

function pressureReference(lines, paths) {
  const quadra = paths.filter(path => path.branch.nozzle === 'クアドラ');
  const candidates = quadra.length ? quadra : paths;
  // Compare pump-side requirements, including the loss on each line.
  return candidates.reduce((best, path) =>
    requiredPressure(lines, path) > requiredPressure(lines, best) ? path : best);
}

function solve(lines, p) {
  const nozzles = [];
  const equipment = [];
  if (p === 0) {
    for (const line of lines) {
      for (const path of line.outlets) {
        nozzles[path.id] = { q: 0, p: 0, force: path.reactionCoefficient === null ? null : 0 };
      }
    }
    return { p, nozzles, equipment, total: 0 };
  }
  for (const line of lines) {
    // At a common supply pressure, the flow through the main hose is the sum of its branches.
    const fitting = line.outlets.some(path => !path.closed) ? line.fitting : 0;
    const availablePressure = line.closed ? 0 : p - fitting;
    let upper = availablePressure;
    let lower = Math.min(upper, ...line.outlets.map(path => path.elevation));
    const sumAt = head => line.outlets.reduce((sum, path) =>
      sum + outletFlow(path, head), 0);
    for (let i = 0; i < 48; i++) {
      const head = (lower + upper) / 2;
      if (head + (line.loss + line.valveCoefficient) * sumAt(head) ** 2 > availablePressure) upper = head;
      else lower = head;
    }
    const head = (lower + upper) / 2;
    for (const path of line.outlets) {
      const q = outletFlow(path, head);
      nozzles[path.id] = {
        q, p: path.nozzleCoefficient * q ** 2,
        force: path.reactionCoefficient === null ? null : path.reactionCoefficient * q ** 2
      };
      if (line.fork) {
        const end = nozzles[path.id].p;
        const inlet = path.closed ? 0 : Math.max(0, head - path.valveCoefficient * q ** 2);
        equipment.push({ type: path.branch.diam, index: line.index, branchIndex: path.branchIndex,
          location: path.name + '側', pressure: Math.max(inlet, end), inlet });
      }
    }
    const inlet = line.closed ? 0 : Math.max(0, p - line.valveCoefficient * sumAt(head) ** 2);
    const mainEnd = line.fork ? head + fitting : nozzles[line.outlets[0].id].p;
    equipment.push({ type: line.diameter, index: line.index, branchIndex: null,
      location: line.name + '・主線', pressure: Math.max(inlet, mainEnd), inlet });
  }
  return { p, nozzles, equipment, total: nozzles.reduce((sum, nozzle) => sum + nozzle.q, 0) };
}

function outletWarnings(nozzle, target) {
  const danger = [];
  const low = [];
  if (nozzle.force !== null && nozzle.force >= reactionReference) {
    danger.push('反動力注意');
  }
  if (nozzle.q === 0) low.push('放水見込みなし');
  else if (nozzle.q < target.q * lowFlowFraction) low.push('設定流量の80％未満');
  return { danger, low };
}

function appendOutletWarnings(container, warnings, force) {
  const reaction = document.createElement('span');
  reaction.className = 'outlet-warning reaction-readout';
  reaction.classList.toggle('danger', warnings.danger.length > 0);
  const value = force === null ? '—' : Math.round(force) + ' N';
  reaction.textContent = (warnings.danger[0] ?? '反動力') + ' ' + value;
  container.append(reaction);
  if (warnings.low.length) {
    const low = document.createElement('span');
    low.className = 'outlet-warning low-output';
    low.textContent = '↓ ' + warnings.low.join(' ／ ');
    container.append(low);
  }
}

function waterSource() {
  // Preserve suction settings saved before the source selector was introduced.
  return data.waterSource ?? (suctionHeights.includes(data.suctionHeight) ? 'draft' : '');
}

function estimateDraftFlow({ height, count, diameter, pressure, hPa, temperature }) {
  if (!suctionHeights.includes(height) || ![1, 2].includes(count)
      || !Number.isFinite(diameter) || diameter <= 0 || !Number.isFinite(hPa) || hPa <= 0
      || !Number.isFinite(temperature) || temperature < 0 || temperature > 60
      || !Number.isFinite(pressure) || pressure <= 0 || pressure > 1.4) return null;

  // Relative to the existing 7.8 m reference at 1013 hPa and an assumed 20 °C.
  const vapourKPa = celsius => 0.61094 * Math.exp(17.625 * celsius / (celsius + 243.04));
  const availableHead = 7.8 - height + (hPa - 1013) / 98.0665
    - (vapourKPa(temperature) - vapourKPa(20)) / 9.80665;
  // Fire-water design example: 2.1 m hose loss + 0.2 m strainer loss at 1000 L/min.
  // Assume equal branches, equal reference length, and quadratic loss.
  const lossAtReferenceFlow = 2.1 * (75 / diameter) ** 5 + 0.2;
  const suctionFlow = count * 1000 * Math.sqrt(Math.max(0, availableHead) / lossAtReferenceFlow);
  // Tokyo Fire Department, pump performance study (part 1), Table 8.
  // Use the lower measured value of the two pump types at each test height.
  // https://www.tfd.metro.tokyo.lg.jp/content/safetyreport/000005291.pdf
  const [atOneMetre, atFourAndHalfMetres] = count === 1 ? [1340, 1030] : [2150, 1690];
  const fraction = (Math.max(1, Math.min(4.5, height)) - 1) / 3.5;
  const testedFlow = atOneMetre + fraction * (atFourAndHalfMetres - atOneMetre);
  const referenceFlow = pressure <= 0.85 ? 2000 : 1400;
  return Math.min(suctionFlow, testedFlow, referenceFlow);
}

function waterSupplyCheck(result) {
  const source = waterSource();
  const suppliesWater = result.total > 0;
  if (source === 'hydrant') {
    const { hydrantMeterFlow, hydrantStatic, hydrantResidual } = data;
    let supplied = hydrantMeterFlow;
    let details = '';
    if (!Number.isFinite(supplied) || supplied < 0) {
      if (hydrantStatic == null || hydrantResidual == null) {
        return { label: '消火栓', summary: '給水条件未入力', shortage: false };
      }
      if (!(hydrantStatic > 0 && hydrantResidual > 0 && hydrantResidual <= hydrantStatic)) {
        return { label: '消火栓', summary: '入口圧の条件を確認', shortage: false };
      }
      const drop = (1 - hydrantResidual / hydrantStatic) * 100;
      const pressureDrop = '圧力低下 ' + drop.toFixed(1) + '%';
      const additional = [10, 20, 30].findIndex(limit => drop <= limit + 1e-9);
      if (additional === -1) {
        return { label: '消火栓', summary: pressureDrop + ' ／ 追加口数は判定保留', shortage: false };
      }
      const extraOutlets = 3 - additional;
      supplied = 400 * (1 + extraOutlets);
      details = pressureDrop + ' ／ 追加' + extraOutlets + '口相当';
    }
    const difference = result.total - supplied;
    const shortage = suppliesWater && difference > 1e-6;
    const deficit = difference < 1 ? '1 L/min未満' : flowText(difference);
    return { label: '消火栓', flow: flowText(supplied), details, deficit, shortage };
  }
  if (source !== 'draft' || !suppliesWater) return null;
  const supplied = estimateDraftFlow({
    height: data.suctionHeight, count: data.suctionCount,
    diameter: preferences.suctionDiameter, pressure: result.p,
    hPa: data.draftPressure, temperature: data.waterTemperature ?? seasonalWaterTemperature
  });
  const label = '無圧水利';
  if (supplied === null) return { label, summary: '給水量の試算不可' };
  const difference = result.total - supplied;
  return { label, flow: flowText(supplied), details: '参考値',
    deficit: difference < 1 ? '1 L/min未満' : flowText(difference), shortage: difference > 1e-6 };
}

function pumpWarnings(result) {
  if (result.p <= 0) return '計算値が0 MPa以下。実測値を確認';
  if (result.total <= 0) return '';
  const warnings = [];
  // Standard A-2 test points at 3 m suction lift. No interpolation or vehicle capacity claim.
  const withinReference = (result.p <= 0.85 && result.total <= 2000)
    || (result.p <= 1.4 && result.total <= 1400);
  if (!withinReference) warnings.push('A-2級の規格試験点から送水可否を判断できない範囲');
  if (waterSource() === 'draft' && data.suctionHeight > 3) warnings.push('吸水高さが規格試験条件（3 m）超。実車の性能を確認');
  return warnings.join(' ／ ');
}

function equipmentChecks(result) {
  return result.equipment.map(({ type, index, branchIndex, location, pressure, inlet }) => {
    const limit = preferences.equipmentLimits[type];
    const exceeded = Number.isFinite(limit) && pressure > limit + 1e-9;
    const label = (equipmentTypes[type] ?? type + ' mmホース') + '（' + location + '）';
    const value = estimatedPressureText(pressure)
      + (Number.isFinite(limit) ? ' ／ 警告参考値 ' + pressureText(limit) : ' ／ 使用圧未設定')
      + (exceeded ? ' ／ 警告参考値超過' : '');
    return { label, value, exceeded, index, branchIndex, inlet };
  });
}

function showHoseWarning(button, checks, index, branchIndex) {
  const exceeded = checks.filter(check =>
    check.exceeded && check.index === index && check.branchIndex === branchIndex);
  if (!exceeded.length) return;
  button.classList.add('hose-pressure-warning', 'flash-over');
  const heading = document.createElement('strong');
  heading.className = 'equipment-alert-heading';
  heading.textContent = '圧力超過';
  const risk = document.createElement('small');
  risk.className = 'equipment-alert-risk';
  risk.textContent = '破損の危険';
  button.append(heading, risk);
  button.setAttribute('aria-label', button.getAttribute('aria-label') + '、圧力超過、破損の危険');
}

function elevationLabel(value) {
  return (value > 0 ? '+' : value < 0 ? '−' : '') + Math.abs(value) + ' m';
}
function control(label, handler, ariaLabel) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.onclick = handler;
  if (ariaLabel) button.setAttribute('aria-label', ariaLabel);
  return button;
}

function lineCard(title, handler, ariaLabel) {
  const button = control('', handler, ariaLabel);
  button.classList.add('line-card');
  const heading = document.createElement('span');
  heading.className = 'line-card-title';
  heading.textContent = title;
  button.append(heading);
  return button;
}

function alignHoses() {
  const map = $('map');
  const bounds = map.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  for (const row of $('lines').querySelectorAll('[data-line]')) {
    const key = row.dataset.line;
    const port = document.querySelector('[data-port="' + key + '"]');
    const portBounds = port.getBoundingClientRect();
    const rowBounds = row.getBoundingClientRect();
    const center = portBounds.left + portBounds.width / 2;
    const x = (data.flipped ? bounds.right - center : center - bounds.left) / bounds.width * 300;
    const y = (portBounds.top + portBounds.height / 2 - bounds.top) / bounds.height * 192;
    const end = (rowBounds.top + rowBounds.height / 2 - bounds.top) / bounds.height * 192;
    const rear = key.endsWith('rear');
    const offset = y + (y < 96 ? -1 : 1) * (rear ? 21 : 7);
    document.querySelector('[data-hose="' + key + '"]').setAttribute('d',
      `M${x} ${y}V${offset}H196C226 ${offset} 237 ${end} 267 ${end}H300`);
  }
}

function nozzleEstimate(nozzle) {
  return '推定 ' + nozzleFlowText(roundEstimatedFlow(nozzle.q)) + ' ／ ' + nozzle.p.toFixed(2) + ' MPa';
}

function toggleNozzle(branch) {
  const previousOutputs = new Map();
  if (!branch.stopped) {
    const result = calculate();
    if (result.paths.length) {
      const { nozzles } = solve(result.lines, manualPressure ?? adjustedPressure);
      for (const path of result.paths) {
        if (path.branch !== branch) previousOutputs.set(path.branch, nozzleEstimate(nozzles[path.id]));
      }
    }
  }
  branch.stopped = !branch.stopped;
  save(previousOutputs);
}

function pressureForAdjustment(result) {
  if (result.paths.some(path => path.closed || path.valveCoefficient > 0)
      || result.lines?.some(line => line.valveCoefficient > 0)) {
    result = calculate(data.lines, true);
  }
  return result.reference ? Math.max(0, requiredPressure(result.lines, result.reference)) : 0;
}

function renderManualControls(result, solution) {
  const active = manualPressure !== null;
  const toggle = $('manual-pump-toggle');
  toggle.textContent = active ? 'マニュアル送水調整を終了' : 'マニュアル送水調整';
  toggle.setAttribute('aria-pressed', String(active));
  toggle.disabled = !active && !solution;
  $('manual-pump-controls').hidden = !active;
  if (!active) return;
  const pressure = $('manual-pressure');
  const flow = $('manual-flow');
  pressure.disabled = !solution || Boolean(valveSelection);
  flow.disabled = !solution || Boolean(valveSelection);
  pressure.max = manualPressureMax;
  flow.max = solution ? solve(result.lines, manualPressureMax).total : 0;
  pressure.value = manualPressure;
  flow.value = solution?.total ?? 0;
  for (const button of $('manual-pump-controls').querySelectorAll('[data-manual-input]')) {
    const input = $(button.dataset.manualInput);
    const bound = Number(button.dataset.delta) < 0 ? input.min : input.max;
    button.disabled = input.disabled || Math.abs(input.valueAsNumber - Number(bound)) < 1e-6;
  }
  $('manual-pressure-value').textContent = manualPressure.toFixed(2) + ' MPa';
  $('manual-flow-value').textContent = solution ? estimatedFlowText(solution.total) : '—';
}

function pressureForTotalFlow(lines, target, limit) {
  if (target <= 0) return 0;
  if (target >= solve(lines, limit).total) return limit;
  let lower = 0;
  let upper = limit;
  for (let index = 0; index < 32; index++) {
    const middle = (lower + upper) / 2;
    if (solve(lines, middle).total < target) lower = middle;
    else upper = middle;
  }
  return (lower + upper) / 2;
}

function hasValveAdjustments() {
  return data.lines.some(line => line.active && (valveOpening(line.valveOpening) < 100
    || (line.fork && line.branches.some(branch => branch.active && valveOpening(branch.valveOpening) < 100))));
}

function appendHoseInlet(card, checks, index, branchIndex) {
  const check = checks.find(item => item.index === index && item.branchIndex === branchIndex);
  if (!check) return;
  const inlet = document.createElement('small');
  inlet.className = 'hose-inlet';
  inlet.textContent = '入口 ' + check.inlet.toFixed(2) + ' MPa';
  card.append(inlet);
}

function valveTarget() {
  const line = data.lines[valveSelection.index];
  return valveSelection.fork ? line.branches[valveSelection.branch] : line;
}

function valveFacesLeft() {
  if (valveSelection.fork) return valveSelection.branch === 0;
  return ports[valveSelection.index].key.endsWith('rear') !== Boolean(data.flipped);
}

function valveTrigger(selection = valveSelection) {
  const { key } = ports[selection.index];
  return selection.fork ? $('fork-valve-' + key) : document.querySelector('[data-port="' + key + '"]');
}

function openValve(index, fork) {
  closeValve(false);
  valveSelection = { index, fork, branch: null };
  beforeNozzleStop.clear();
  render();
  (fork ? $('valve-branches').querySelector('button') : $('valve-arc')).focus({ preventScroll: true });
}

function closeValve(restoreFocus = true) {
  if (!valveSelection) return;
  const selection = valveSelection;
  const arc = $('valve-arc');
  if (valvePointer !== null && arc.hasPointerCapture(valvePointer)) arc.releasePointerCapture(valvePointer);
  valvePointer = null;
  valveSelection = null;
  save();
  if (restoreFocus) valveTrigger(selection)?.focus({ preventScroll: true });
}

function positionValve() {
  if (!valveSelection) return;
  const trigger = valveTrigger();
  if (!trigger) return;
  const panel = $('valve-panel');
  const frame = (valveSelection.fork ? trigger.closest('.main-controls') : $('map')).getBoundingClientRect();
  const deck = $('deck').getBoundingClientRect();
  panel.style.visibility = frame.bottom <= deck.top || frame.top >= deck.bottom ? 'hidden' : '';
  panel.style.width = Math.floor(frame.width) + 'px';
  const available = window.visualViewport?.height ?? window.innerHeight;
  const top = Math.max(deck.top, Math.min(frame.top, available - panel.offsetHeight - 5));
  panel.style.left = Math.round(frame.left) + 'px';
  panel.style.top = Math.round(top) + 'px';
}

function renderValve() {
  const panel = $('valve-panel');
  panel.hidden = !valveSelection;
  if (!valveSelection) return;
  const { index, fork, branch } = valveSelection;
  const target = valveTarget();
  $('valve-title').textContent = ports[index].label + (fork ? '・分岐' : '・放口');
  $('valve-branches').hidden = !fork;
  $('edit-valve-line').hidden = fork;
  for (const button of $('valve-branches').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(branch === Number(button.dataset.valveBranch)));
  }
  const arc = $('valve-arc');
  arc.toggleAttribute('hidden', !target);
  if (target) {
    const opening = valveOpening(target.valveOpening);
    const left = valveFacesLeft();
    const angle = opening * Math.PI / 200;
    const x = 30 + 83 * Math.cos(angle);
    const y = 106 - 83 * Math.sin(angle);
    const partial = opening ? ' A83 83 0 0 0 ' + x + ' ' + y : '';
    $('valve-shape').setAttribute('transform', left ? 'translate(150 0) scale(-1 1)' : '');
    $('valve-fill').setAttribute('d', 'M30 106H113' + partial + 'Z');
    $('valve-progress').setAttribute('d', 'M113 106' + partial);
    $('valve-lever').setAttribute('d', 'M30 106 L' + x + ' ' + y);
    $('valve-handle').setAttribute('cx', x);
    $('valve-handle').setAttribute('cy', y);
    $('valve-open-label').setAttribute('x', left ? '120' : '30');
    $('valve-closed-label').setAttribute('x', left ? '37' : '113');
    $('valve-value').setAttribute('x', left ? '88' : '62');
    $('valve-value').textContent = opening + '%';
    arc.setAttribute('aria-valuenow', opening);
    arc.setAttribute('aria-valuetext', opening === 0 ? '全閉' : opening === 100 ? '全開' : opening + '%');
  }
  positionValve();
}

function setValveOpening(value) {
  const target = valveTarget();
  if (!target || valveOpening(target.valveOpening) === value) return;
  target.valveOpening = value;
  beforeNozzleStop.clear();
  render();
}

function setValveFromPointer(event) {
  const transform = $('valve-arc').getScreenCTM();
  if (!transform) return;
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse());
  const x = valveFacesLeft() ? 150 - point.x : point.x;
  const angle = Math.atan2(Math.max(0, 106 - point.y), Math.max(0, x - 30));
  setValveOpening(Math.round(angle * 200 / Math.PI));
}

$('valve-close').onclick = () => closeValve();
$('edit-valve-line').onclick = () => {
  const { index } = valveSelection;
  closeValve(false);
  startEdit(index);
};
for (const button of $('valve-branches').querySelectorAll('button')) {
  button.onclick = () => {
    valveSelection.branch = Number(button.dataset.valveBranch);
    renderValve();
    $('valve-arc').focus({ preventScroll: true });
  };
}
const valveArc = $('valve-arc');
valveArc.onpointerdown = event => {
  if (!valveSelection || event.button !== 0 || valvePointer !== null) return;
  valvePointer = event.pointerId;
  valveArc.setPointerCapture(valvePointer);
  setValveFromPointer(event);
};
valveArc.onpointermove = event => {
  if (valvePointer === event.pointerId) setValveFromPointer(event);
};
function endValveDrag(event) {
  if (valvePointer !== event.pointerId) return;
  valvePointer = null;
  save();
}
valveArc.onpointerup = valveArc.onpointercancel = valveArc.onlostpointercapture = endValveDrag;
valveArc.onkeydown = event => {
  if (!valveSelection) return;
  const current = valveOpening(valveTarget().valveOpening);
  const keys = {
    Home: 0, End: 100, ArrowUp: current + 1, ArrowDown: current - 1,
    ArrowRight: current + (valveFacesLeft() ? 1 : -1),
    ArrowLeft: current + (valveFacesLeft() ? -1 : 1)
  };
  if (!Object.hasOwn(keys, event.key)) return;
  event.preventDefault();
  setValveOpening(Math.max(0, Math.min(100, keys[event.key])));
  save();
};
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && valveSelection) closeValve();
});
window.addEventListener('resize', positionValve);
document.addEventListener('scroll', positionValve, true);

function render() {
  const result = calculate();
  const targetPressure = pressureForAdjustment(result);
  const manual = manualPressure !== null;
  $('main').classList.toggle('manual-active', manual);
  const pumpPressure = manualPressure ?? adjustedPressure;
  const canAdjust = result.ok && Math.abs(targetPressure - adjustedPressure) > 1e-9;
  const solution = result.paths.length ? solve(result.lines, pumpPressure) : null;
  let hasLowOutput = false;
  let hasHighReaction = false;
  $('deck').classList.toggle('flipped', Boolean(data.flipped));
  $('flip').setAttribute('aria-pressed', String(Boolean(data.flipped)));
  const equipment = solution ? equipmentChecks(solution) : [];
  const valvesAdjusted = hasValveAdjustments();
  const showInlets = Boolean(valveSelection) || valvesAdjusted;
  const list = $('lines');
  const lineScroll = list.scrollTop;
  list.replaceChildren();
  data.lines.forEach((line, index) => {
    const { key, label } = ports[index];
    const allowed = line.fork ? line.branches : line.branches.slice(0, 1);
    const active = allowed.filter(branch => branch.active);
    const opening = valveOpening(line.valveOpening);
    const paused = active.length > 0 && (opening === 0
      || active.every(branch => branch.stopped || (line.fork && valveOpening(branch.valveOpening) === 0)));
    const port = document.querySelector('[data-port="' + key + '"]');
    port.classList.toggle('configured', line.active);
    port.setAttribute('aria-expanded', String(Boolean(valveSelection && !valveSelection.fork && valveSelection.index === index)));
    port.setAttribute('aria-label', '車両' + label + 'の放口' + (opening < 100 ? '、開度 ' + opening + '%' : ''));
    const hose = document.querySelector('[data-hose="' + key + '"]');
    hose.classList.toggle('attached', line.active);
    hose.classList.toggle('paused', paused);
    if (!line.active) return;

    const row = document.createElement('div');
    row.className = paused ? 'line paused' : 'line';
    row.classList.toggle('has-fork', line.fork === true);
    row.dataset.line = key;
    row.style.setProperty('--slot', index + 1);
    const main = lineCard('主線（' + label + '）', () => startEdit(index), label + 'の主線を編集');
    const mainDetails = document.createElement('small');
    mainDetails.textContent = `${line.diam} mm × ${line.count}本${line.fork ? '' : '・直結'}`;
    main.append(mainDetails);
    if (opening < 100) main.append(text('放口 ' + opening + '%'));
    if (showInlets) appendHoseInlet(main, equipment, index, null);
    showHoseWarning(main, equipment, index, null);
    const mainControls = document.createElement('div');
    mainControls.className = 'main-controls';
    mainControls.append(main);
    if (line.fork) {
      const fork = control('分岐', () => openValve(index, true), label + 'の分岐バルブを調整');
      fork.id = 'fork-valve-' + key;
      fork.className = 'fork-valve';
      fork.setAttribute('aria-expanded', String(Boolean(valveSelection?.fork && valveSelection.index === index)));
      mainControls.append(fork);
    }
    const branches = document.createElement('div');
    branches.className = 'branches';

    allowed.forEach((branch, branchIndex) => {
      const name = line.fork ? (branchIndex === 0 ? '筒先 A' : '筒先 B') : '筒先';
      const group = document.createElement('div');
      group.className = line.fork ? 'branch with-hose' : 'branch';
      if (line.fork) {
        const branchLabel = branchIndex === 0 ? 'A' : 'B';
        const hoseEdit = lineCard('枝線 ' + branchLabel, () => startEdit(index, branchIndex, 'hose'),
          label + 'の枝線 ' + branchLabel + 'を編集');
        const hoseDetails = document.createElement('small');
        hoseDetails.textContent = branch.count ? branch.diam + ' mm × ' + branch.count + '本' : '本数未設定';
        hoseEdit.append(hoseDetails);
        const branchOpening = valveOpening(branch.valveOpening);
        if (branchOpening < 100) hoseEdit.append(text('開度 ' + branchOpening + '%'));
        if (showInlets) appendHoseInlet(hoseEdit, equipment, index, branchIndex);
        showHoseWarning(hoseEdit, equipment, index, branchIndex);
        group.append(hoseEdit);
      }
      const edit = (branch.active ? lineCard : control)(branch.active ? name : '＋ ' + name + 'を追加',
        () => startEdit(index, branchIndex), label + 'の' + name + (branch.active ? 'を編集' : 'を追加'));
      if (branch.active) {
        const details = document.createElement('small');
        const [size, target] = (branch.setting ?? '').split('/');
        details.textContent = !branch.setting ? '筒先設定なし' : branch.nozzle === 'クアドラ'
          ? 'クアドラ ' + nozzleFlowText(Number(size)) + 'レンジ・' + Number(target).toFixed(2) + ' MPa'
          : 'ダブコン ' + size + ' mm・' + (branch.smoothMode === 'pressure'
            ? Number(target).toFixed(2) + ' MPa' : nozzleFlowText(Number(target)));
        edit.append(details);
        if (branch.elevation) {
          const elevation = document.createElement('small');
          elevation.className = 'nozzle-elevation';
          elevation.textContent = '高低差 ' + elevationLabel(branch.elevation);
          edit.append(elevation);
        }
      }
      const path = result.paths.find(item => item.index === index && item.branchIndex === branchIndex);
      if (path) {
        const nozzle = solution.nozzles[path.id];
        const warnings = outletWarnings(nozzle, path.target);
        if (path.closed) warnings.low.length = 0;
        if (warnings.danger.length) {
          hasHighReaction = true;
          edit.classList.add('flash-over');
        }
        if (warnings.low.length) {
          hasLowOutput = true;
          edit.classList.add('flash-under');
        }
        const estimate = document.createElement('small');
        estimate.className = 'mixed-estimate';
        if (warnings.low.length && !warnings.danger.length) estimate.classList.add('low-output');
        const flowValue = document.createElement('span');
        flowValue.textContent = nozzleFlowText(roundEstimatedFlow(nozzle.q));
        flowValue.classList.toggle('nozzle-over-reference', nozzle.q > path.target.q + 1e-6);
        const pressureValue = document.createElement('strong');
        pressureValue.textContent = nozzle.p.toFixed(2) + ' MPa';
        pressureValue.classList.toggle('nozzle-over-reference', nozzle.p > path.target.p + 1e-6);
        estimate.append('推定 ', flowValue, ' ／ ', pressureValue);
        const previousOutput = beforeNozzleStop.get(branch);
        if (previousOutput && previousOutput !== estimate.textContent &&
            !warnings.danger.length && !warnings.low.length &&
            !equipment.some(check => check.exceeded && check.index === index &&
              (check.branchIndex === null || check.branchIndex === branchIndex))) {
          estimate.classList.add('output-changed');
        }
        edit.append(estimate);
        const warning = document.createElement('small');
        warning.className = 'mixed-estimate';
        appendOutletWarnings(warning, warnings, nozzle.force);
        if (path.closed) warning.append(text(line.valveOpening === 0 ? '放口 全閉' : '分岐 全閉'));
        if (warning.childElementCount) edit.append(warning);
        if (!manual && !valveSelection && path.id === result.reference?.id && adjustedPressure > 0 &&
            !canAdjust) {
          const basis = document.createElement('small');
          basis.className = 'pressure-basis';
          basis.textContent = '◆送水圧の算定元';
          edit.append(basis);
        }
      } else if (branch.active && branch.setting) {
        const reaction = document.createElement('small');
        appendOutletWarnings(reaction, { danger: [], low: [] }, branch.stopped ? 0 : null);
        edit.append(reaction);
      }
      group.append(edit);
      if (branch.active && branch.setting) {
        const stop = control(branch.stopped ? '再開' : '停止', () => {
          toggleNozzle(branch);
          $(stop.id)?.focus();
        }, label + 'の' + name + (branch.stopped ? 'を再開' : 'を停止'));
        stop.id = `stop-${key}-${branchIndex}`;
        stop.className = branch.stopped ? 'stop paused' : 'stop';
        group.append(stop);
      }
      branches.append(group);
    });
    row.append(mainControls, branches);
    list.append(row);
  });
  if (!data.lines.some(line => line.active)) {
    const hint = document.createElement('p');
    hint.textContent = '車両の放口をタップしてホースラインを設定';
    list.append(hint);
  }
  updateLayout();
  if (manual) list.scrollTop = lineScroll;
  const pr = document.querySelector('.pressure');
  const configured = data.lines.some(line => line.active);
  pr.textContent = pumpPressure.toFixed(2) + ' MPa';
  $('pump-heading').textContent = valveSelection ? '吐出圧力（固定）'
    : manual ? '吐出圧力（手動）' : valvesAdjusted ? '吐出圧力' : '必要送水圧力';
  $('throttle').hidden = manual;
  renderManualControls(result, solution);
  $('throttle').disabled = !result.ok || Boolean(valveSelection);
  $('throttle').textContent = valvesAdjusted ? 'スロットル調整（全開基準）' : 'スロットル調整';
  $('manual-pump-toggle').disabled = Boolean(valveSelection) || (!manual && !solution);
  $('total').hidden = !solution;
  $('total-value').textContent = solution ? estimatedFlowText(solution.total) : '';
  $('total-status').hidden = result.ok;
  const water = solution ? waterSupplyCheck(solution) : null;
  const supplyEstimate = $('supply-estimate');
  supplyEstimate.replaceChildren();
  if (water?.flow) {
    const rows = [[water.label + '　推定給水量', water.flow]];
    if (water.shortage) rows.push(['給水不足の見込み', water.deficit]);
    for (const [label, value] of rows) {
      const row = document.createElement('div');
      const amount = document.createElement('strong');
      amount.className = 'supply-amount';
      amount.textContent = value;
      const caption = document.createElement('div');
      caption.textContent = label;
      row.append(caption, amount);
      if (label === '給水不足の見込み') row.classList.add('danger');
      supplyEstimate.append(row);
    }
    if (water.details) supplyEstimate.append(text(water.details));
  } else if (water) {
    supplyEstimate.textContent = water.label + ' ' + water.summary;
  }
  const alert = $('alert');
  const hasOver = canAdjust && (hasHighReaction || adjustedPressure > 1.4);
  const hasUnder = canAdjust && hasLowOutput;
  $('throttle').classList.toggle('flash-over', hasOver);
  $('throttle').classList.toggle('flash-under', hasUnder);
  $('throttle').setAttribute('aria-label', [$('throttle').textContent,
    hasOver ? '超過警告あり' : '', hasUnder ? '圧力不足あり' : ''].filter(Boolean).join('、'));
  alert.textContent = solution ? (pumpPressure > 0 ? pumpWarnings(solution) : '')
    : !result.ok ? '未入力の筒先・ホースがあります'
    : configured ? '全線停止中' : '';
  renderValve();
}
function updateLayout() {
  const map = $('map');
  if (!map.offsetHeight) return;
  map.style.setProperty('--lines-height', $('lines').offsetHeight + 'px');
  map.style.setProperty('--truck-scale', String(176 / map.offsetHeight));
  alignHoses();
}
function closeOverlay() { $('overlay').close(); }
function startEdit(index, branchIndex = null, mode = 'nozzle') {
  closeValve(false);
  const line = data.lines[index];
  const branch = line.branches[branchIndex];
  const editingMainHose = branchIndex === null && line.active && Boolean(line.branches[0].setting);
  const needsBranchSetup = line.fork && branch &&
    (!branch.active || !branch.setting || !Number.isSafeInteger(branch.count) || branch.count < 1);
  step = branchIndex === null ? 0 : mode === 'hose' || needsBranchSetup ? 2 : 3;
  const editMode = editingMainHose ? 'hose' : needsBranchSetup ? 'nozzle' : mode;
  ctx = { i: index, j: branchIndex, mode: editMode, firstStep: step,
    draft: structuredClone(line) };
  $('delete').hidden = !line.active || branchIndex !== null;
  draw();
  $('overlay').showModal();
  $('close').focus();
}
function back() {
  const { draft, firstStep } = ctx;
  if (step === firstStep) { closeOverlay(); return; }
  if (step === 3 && !draft.fork) step = 1;
  else step--;
  if (step === 0 && draft.active && draft.branches[0].setting) ctx.mode = 'hose';
  draw();
}
function advance(next) { step = next; draw(); }
function finish() {
  ctx.draft.active = true;
  if (ctx.mode !== 'hose') ctx.draft.branches[ctx.j ?? 0].active = true;
  data.lines[ctx.i] = ctx.draft;
  save();
  closeOverlay();
}
function choice(label, handler, selected = null, className = '') {
  const button = control(label, handler);
  if (className) button.classList.add(className);
  if (selected !== null) button.setAttribute('aria-pressed', String(selected));
  return button;
}

function updateSelectedField(field) {
  if (field.matches('select, input[type=number]')) {
    field.classList.toggle('selected', field.value !== '' && field.validity.valid);
  }
}

for (const id of ['overlay', 'water-settings']) {
  $(id).addEventListener('input', event => updateSelectedField(event.target));
  $(id).addEventListener('change', event => updateSelectedField(event.target));
}
function grid(n){const d=document.createElement('div');d.className='choices '+({2:'two',3:'three',4:'four',5:'five',6:'six'}[n]);return d}
function text(s){const d=document.createElement('div');d.className='hint';d.textContent=s;return d}
function elevationControl(branch, canSave) {
  const group = document.createElement('div');
  group.className = 'elevation';
  const label = text('筒先との高低差');
  label.id = 'nozzle-elevation-label';
  const choices = document.createElement('div');
  choices.className = 'elevation-choices';
  choices.setAttribute('role', 'group');
  choices.setAttribute('aria-labelledby', label.id);
  for (const value of elevations) {
    const selected = value === (branch.elevation ?? 0);
    const button = choice(elevationLabel(value), () => {
      branch.elevation = value;
      if (canSave) finish();
      else draw();
    }, selected);
    choices.append(button);
  }
  group.append(label, choices, text('ポンプより高い場合は＋、低い場合は−'));
  return group;
}
function hoseControls(target, onCount, allowLong) {
  const group = document.createElement('div');
  group.className = 'hose-controls';
  const diameters = grid(2);
  for (const diameter of [65, 50]) {
    diameters.append(choice(diameter + ' mm', () => {
      target.diam = diameter;
      draw();
    }, target.diam === diameter));
  }
  const counts = grid(5);
  for (let count = 1; count <= 10; count++) {
    counts.append(choice(count + ' 本', () => {
      target.count = count;
      onCount();
    }, target.count === count));
  }
  if (allowLong) {
    const entry = document.createElement('form');
    entry.className = 'long-hose-entry';
    entry.hidden = true;
    const label = document.createElement('label');
    label.textContent = '主線の本数（11本以上）';
    const input = document.createElement('input');
    input.type = 'number';
    input.inputMode = 'numeric';
    input.min = '11';
    input.step = '1';
    input.required = true;
    if (target.count >= 11) input.value = target.count;
    updateSelectedField(input);
    const apply = document.createElement('button');
    apply.type = 'submit';
    apply.textContent = '決定';
    label.append(input);
    entry.append(label, apply);
    entry.onsubmit = event => {
      event.preventDefault();
      if (!Number.isSafeInteger(input.valueAsNumber)) {
        input.setCustomValidity('本数を整数で入力してください。');
        input.reportValidity();
        return;
      }
      target.count = input.valueAsNumber;
      onCount();
    };
    input.oninput = () => input.setCustomValidity('');
    const longer = choice(target.count >= 11 ? '11本以上（' + target.count + '本）' : '11本以上', () => {
      entry.hidden = false;
      input.focus();
    }, target.count >= 11);
    longer.type = 'button';
    counts.append(longer);
    group.append(entry);
  }
  for (const [label, choices] of [['ホース径', diameters], ['本数（1本20m）', counts]]) {
    const field = document.createElement('div');
    field.className = 'hose-field';
    field.append(text(label), choices);
    group.append(field);
  }
  if (allowLong) group.append(group.querySelector(".long-hose-entry"));
  return group;
}
function draw() {
  const { draft: line, j, i, mode, firstStep } = ctx;
  const b = line.branches[j ?? 0];
  const o = $('options');
  o.replaceChildren();
  o.scrollTop = 0;
  $('overlay').classList.toggle('branch-hose-step', step === 2);
  const name = j === null ? '主線' : line.fork ? (j === 0 ? 'A' : 'B') : '直結';
  const titles = ['ホース径・本数', '分岐金具', '枝線のホース径・本数', '筒先種類', '筒先設定'];
  $('title').textContent = ports[i].label + 'の放口 ' + name + '｜' + titles[step];
  $('back').hidden = step === firstStep;

  if (step === 0 || step === 2) {
    const onCount = mode === 'hose' ? finish : () => advance(step === 0 ? 1 : 3);
    o.append(hoseControls(step === 0 ? line : b, onCount, step === 0));
    if (step === 0 && mode === 'hose') {
      o.append(choice('分岐金具の設定を変更', () => {
        ctx.mode = 'nozzle';
        advance(1);
      }));
    }
    return;
  }
  if (step === 1) {
    const branches = grid(2);
    branches.append(
      choice('分岐金具 あり', () => {
        line.fork = true;
        line.branches[0].active = true;
        advance(2);
      }, line.fork === true),
      choice('分岐金具 なし', () => {
        line.fork = false;
        line.branches[0].active = true;
        line.branches[1] = emptyBranch();
        advance(3);
      }, line.fork === false)
    );
    o.append(branches);
    return;
  }
  if (step === 3) {
    o.append(elevationControl(b, j !== null && b.active && Boolean(b.setting)));
    const nozzles = grid(2);
    for (const nozzle of ['ダブコン', 'クアドラ']) {
      nozzles.append(choice(nozzle, () => {
        if (b.nozzle !== nozzle) {
          b.setting = null;
          delete b.smoothMode;
        }
        ctx.smoothMode = b.smoothMode ?? 'flow';
        b.nozzle = nozzle;
        const [size] = (b.setting ?? '').split('/');
        partialDiameter = size && nozzle === 'ダブコン' ? Number(size) : null;
        partialFlow = size && nozzle === 'クアドラ' ? Number(size) : null;
        advance(4);
      }, b.nozzle === nozzle));
    }
    o.append(nozzles);
    return;
  }

const [, savedValue] = (b.setting ?? '').split('/').map(Number);
if (b.nozzle === 'ダブコン') {
  const diameters = grid(6);
  for (const diameter of nozzleDiameters) {
    diameters.append(choice(String(diameter), () => { partialDiameter = diameter; draw(); },
      partialDiameter === diameter));
  }
  const pressureMode = ctx.smoothMode === 'pressure';
  const modeButton = control(pressureMode ? 'ノズル圧力（MPa）' : '流量（L/min）', () => {
    ctx.smoothMode = pressureMode ? 'flow' : 'pressure';
    draw();
    $('smooth-mode').focus();
  }, pressureMode ? 'ノズル圧力から流量に切り替え' : '流量からノズル圧力に切り替え');
  modeButton.id = 'smooth-mode';
  const values = grid(5);
  const candidates = pressureMode ? smoothPressures : smoothFlowCandidates.filter(flow =>
    (smoothNozzle(partialDiameter, flow)?.p ?? Infinity) <= smoothPressures.at(-1));
  for (const value of candidates) {
    const nozzle = smoothNozzle(partialDiameter, value, ctx.smoothMode);
    const selected = partialDiameter === Number(b.setting?.split('/')[0])
      && ctx.smoothMode === (b.smoothMode ?? 'flow') && savedValue === value;
    const button = choice(pressureMode ? value.toFixed(2) : nozzleFlowValue(value), () => {
      b.setting = partialDiameter + '/' + value;
      b.smoothMode = ctx.smoothMode;
      finish();
    }, selected, !pressureMode && nozzle?.force > smoothTwoPersonReactionReference
      ? 'high-reaction' : nozzle?.force >= reactionReference ? 'caution' : '');
    if (button.classList.contains('high-reaction')) {
      button.setAttribute('aria-label', nozzleFlowText(value) + '、反動力注意');
    }
    button.disabled = partialDiameter === null;
    values.append(button);
  }
  o.append(text('口径（mm）'), diameters, modeButton, values);
  if (partialDiameter === null) o.append(text('先に口径を選択してください'));
  else if (!pressureMode && !candidates.length) {
    o.append(text('この口径で表示できる流量候補がありません。'));
  } else if (!pressureMode) {
    o.append(text('赤：推定反動力が2人保持の参考値（300 N）を超過'));
  }
}
else {
  const ranges = grid(4);
  for (const range of quadraRanges) {
    ranges.append(choice(nozzleFlowValue(range), () => { partialFlow = range; draw(); },
      partialFlow === range));
  }
  const pressures = [...new Set([0.5, 0.6, 0.7, savedValue].filter(Number.isFinite))].sort((a, b) => a - b);
  const targets = grid(pressures.length);
  for (const pressure of pressures) {
    const button = choice(pressure.toFixed(2), () => {
      if (partialFlow === null) return;
      b.setting = partialFlow + '/' + pressure;
      finish();
    }, pressure === savedValue);
    button.disabled = partialFlow === null;
    targets.append(button);
  }
  o.append(text('噴霧の流量レンジ（L/min）'), ranges, text('目標ノズル圧力（MPa）'), targets,
    text(quadraFlowNote));
}
}
const preferencesDialog = $('preferences');
const preferencesForm = $('preferences-form');
const preferencesStatus = $('preferences-status');
const limitInputs = Object.keys(defaultEquipmentLimits).map(key => [key, $('limit-' + key)]);

const diameterInput = $('suction-diameter');

let preferenceLocation;
function fillPreferencesForm(settings) {
  preferenceLocation = settings.location;
  $('default-location').textContent = locationLabel(preferenceLocation);
  diameterInput.value = settings.suctionDiameter;
  for (const [key, input] of limitInputs) input.value = settings.equipmentLimits[key];
}

$('edit-preferences').onclick = () => {
  fillPreferencesForm(preferences);
  preferencesStatus.textContent = '';
  preferencesDialog.showModal();
};
$('choose-default-location').onclick = () => terrain.open(preferenceLocation, point => {
  preferenceLocation = point;
  $('default-location').textContent = locationLabel(point);
});
$('offline-map').onclick = () => terrain.open(preferenceLocation, null);
$('close-preferences').onclick = () => preferencesDialog.close();
$('reset-preferences').onclick = () => {
  if (!confirm('圧力警告値・吸管径・既定地点を初期化しますか？')) return;
  preferences = { equipmentLimits: { ...defaultEquipmentLimits }, suctionDiameter: defaultSuctionDiameter, location: null };
  fillPreferencesForm(preferences);
  preferencesStatus.textContent = persistPreferences()
    ? '設定を初期化しました' : 'この画面では初期化しました。端末への保存ができませんでした。';
  render();
};
preferencesForm.onsubmit = event => {
  event.preventDefault();
  if (!preferencesForm.reportValidity()) return;
  const equipmentLimits = Object.fromEntries(limitInputs.map(([key, input]) => [key, input.valueAsNumber]));
  if (Object.values(equipmentLimits).some(limit => !Number.isFinite(limit) || limit <= 0)) {
    preferencesStatus.textContent = '圧力警告値には0より大きい数値を入力してください。';
    return;
  }
  preferences = { equipmentLimits, suctionDiameter: diameterInput.valueAsNumber, location: preferenceLocation };
  const persisted = persistPreferences();
  render();
  if (persisted) preferencesDialog.close();
  else preferencesStatus.textContent = 'この画面に反映しました。端末への保存ができませんでした。';
};

const waterDialog = $('water-settings');
const waterGuide = $('water-guide');
$('open-water-guide').onclick = () => waterGuide.showModal();
$('close-water-guide').onclick = () => waterGuide.close();

const waterSourceInput = $('water-source');
const suctionInput = $('suction-height');
const suctionCountInput = $('suction-count');
const draftPressureInput = $('draft-pressure');
let draftPoint, draftPressureSource, draftPressureRequest;
const draftPressureStatus = $('draft-pressure-status');
const chooseDraftPoint = $('choose-draft-location');
const waterSave = $('water-settings-form').querySelector('[type=submit]');
function showDraftPoint() {
  const point = draftPoint ?? preferences.location;
  $('draft-location').textContent = locationLabel(point);
  chooseDraftPoint.textContent = point ? '今回だけ変更' : '地点を設定';
}
function stopPressureRequest() {
  draftPressureRequest?.abort();
  draftPressureRequest = null;
  waterSave.disabled = false;
}
async function refreshDraftPressure() {
  stopPressureRequest();
  const point = draftPoint ?? preferences.location;
  if (waterSourceInput.value !== 'draft' || !point || draftPressureSource === '手入力') return;
  const request = new AbortController();
  draftPressureRequest = request;
  draftPressureInput.value = '';
  draftPressureSource = '';
  draftPressureStatus.textContent = '現地気圧を取得中';
  waterSave.disabled = true;
  try {
    const result = await terrain.localPressure(point, request.signal);
    if (request !== draftPressureRequest) return;
    draftPressureInput.value = result ? result.value.toFixed(1) : '';
    draftPressureSource = result?.label ?? '';
    draftPressureStatus.textContent = draftPressureSource || '気圧を取得できません。手入力できます。';
  } catch {
    if (request === draftPressureRequest) draftPressureStatus.textContent = '気圧を取得できません。手入力できます。';
  } finally {
    if (request === draftPressureRequest) stopPressureRequest();
  }
}
chooseDraftPoint.onclick = () => terrain.open(draftPoint ?? preferences.location, point => {
  draftPoint = point;
  draftPressureSource = '';
  draftPressureInput.value = '';
  showDraftPoint();
  refreshDraftPressure();
});
draftPressureInput.oninput = () => {
  stopPressureRequest();
  draftPressureSource = draftPressureInput.value === '' ? '' : '手入力';
  draftPressureStatus.textContent = draftPressureSource;
};
waterDialog.addEventListener('close', stopPressureRequest);

const waterTemperatureInput = $('water-temperature');
waterTemperatureInput.placeholder = String(seasonalWaterTemperature);
$('seasonal-water-temperature').textContent = '未入力時：' + seasonalWaterTemperature + ' ℃（季節の参考値）';
const tankVolumeInput = $('tank-volume');
const hydrantMeterInput = $('hydrant-meter-flow');
const hydrantStaticInput = $('hydrant-static');
const hydrantResidualInput = $('hydrant-residual');
suctionInput.append(...suctionHeights.map(height => new Option(height + ' m', String(height))));
function updateWaterSourceFields() {
  const source = waterSourceInput.value;
  $('draft-fields').hidden = suctionInput.disabled = suctionCountInput.disabled = tankVolumeInput.disabled = draftPressureInput.disabled = waterTemperatureInput.disabled = source !== 'draft';
  $('hydrant-fields').hidden = hydrantMeterInput.disabled = hydrantStaticInput.disabled = hydrantResidualInput.disabled = source !== 'hydrant';
}
waterSourceInput.onchange = () => {
  updateWaterSourceFields();
  refreshDraftPressure();
};
$('edit-water-settings').onclick = () => {
  waterSourceInput.value = waterSource();
  suctionInput.value = data.suctionHeight ?? '';
  suctionCountInput.value = data.suctionCount ?? '';
  draftPoint = validLocation(data.draftPoint) ? data.draftPoint : null;
  draftPressureSource = data.draftPressureSource ?? (Number.isFinite(data.draftPressure) ? '手入力' : '');
  draftPressureInput.value = data.draftPressure ?? '';
  draftPressureStatus.textContent = draftPressureSource;
  showDraftPoint();
  waterTemperatureInput.value = data.waterTemperature ?? '';
  tankVolumeInput.value = data.tankVolume ?? '';
  hydrantMeterInput.value = data.hydrantMeterFlow ?? '';
  hydrantStaticInput.value = data.hydrantStatic ?? '';
  hydrantResidualInput.value = data.hydrantResidual ?? '';
  updateWaterSourceFields();
  [waterSourceInput, suctionInput, suctionCountInput, tankVolumeInput, hydrantMeterInput, hydrantStaticInput, hydrantResidualInput].forEach(updateSelectedField);
  waterDialog.showModal();
  refreshDraftPressure();
};
$('water-settings-close').onclick = () => waterDialog.close();
$('water-settings-form').onsubmit = event => {
  event.preventDefault();
  if (!event.currentTarget.reportValidity()) return;
  data.waterSource = waterSourceInput.value;
  if (data.waterSource === 'draft') {
    data.suctionHeight = suctionInput.value === '' ? null : Number(suctionInput.value);
    data.suctionCount = suctionCountInput.value === '' ? null : Number(suctionCountInput.value);
    data.tankVolume = tankVolumeInput.value === '' ? null : tankVolumeInput.valueAsNumber;
    data.draftPressure = draftPressureInput.value === '' ? null : draftPressureInput.valueAsNumber;
    data.draftPressureSource = draftPressureSource;
    data.draftPoint = draftPoint;
    data.waterTemperature = waterTemperatureInput.value === '' ? null : waterTemperatureInput.valueAsNumber;
  }
  if (data.waterSource === 'hydrant') {
    data.hydrantMeterFlow = hydrantMeterInput.value === '' ? null : hydrantMeterInput.valueAsNumber;
    data.hydrantStatic = hydrantStaticInput.value === '' ? null : hydrantStaticInput.valueAsNumber;
    data.hydrantResidual = hydrantResidualInput.value === '' ? null : hydrantResidualInput.valueAsNumber;
  }
  save();
  waterDialog.close();
};
save();
async function refreshSavedDraftPressure() {
  const point = validLocation(data.draftPoint) ? data.draftPoint : preferences.location;
  if (waterSource() !== 'draft' || !point || data.draftPressureSource === '手入力'
      || (!data.draftPressureSource && Number.isFinite(data.draftPressure))) return;
  const previousPressure = data.draftPressure;
  const previousSource = data.draftPressureSource;
  const previousPoint = data.draftPoint;
  data.draftPressure = null;
  render();
  const result = await terrain.localPressure(point, new AbortController().signal);
  if (waterSource() !== 'draft' || data.draftPoint !== previousPoint || data.draftPressure !== null
      || data.draftPressureSource !== previousSource || waterDialog.open) return;
  data.draftPressure = result?.value ?? null;
  data.draftPressureSource = result?.label ?? '';
  if (previousPressure !== data.draftPressure || previousSource !== data.draftPressureSource) save();
}
refreshSavedDraftPressure();

document.querySelectorAll('[data-port]').forEach(button => {
  button.onclick = () => {
    const index = ports.findIndex(port => port.key === button.dataset.port);
    if (data.lines[index].active) openValve(index, false);
    else {
      closeValve(false);
      startEdit(index);
    }
  };
});
$('manual-pump-toggle').onclick = () => {
  manualPressure = manualPressure === null ? Math.min(adjustedPressure, manualPressureMax) : null;
  beforeNozzleStop.clear();
  $('deck').scrollTop = 0;
  $('lines').scrollTop = 0;
  render();
};
$('manual-pressure').oninput = event => {
  manualPressure = event.currentTarget.valueAsNumber;
  beforeNozzleStop.clear();
  render();
};
$('manual-flow').oninput = event => {
  const result = calculate();
  if (!result.paths.length) return;
  manualPressure = pressureForTotalFlow(result.lines, event.currentTarget.valueAsNumber, manualPressureMax);
  beforeNozzleStop.clear();
  render();
};
for (const button of $('manual-pump-controls').querySelectorAll('[data-manual-input]')) {
  button.onclick = () => {
    const input = $(button.dataset.manualInput);
    const next = input.valueAsNumber + Number(button.dataset.delta);
    input.value = Math.max(Number(input.min), Math.min(Number(input.max), next));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
}
$('throttle').onclick = () => {
  const result = calculate();
  if (!result.ok) return;
  const target = pressureForAdjustment(result);
  if (Math.abs(target - adjustedPressure) <= 1e-9) return;
  adjustedPressure = target;
  beforeNozzleStop.clear();
  render();
};
$('flip').onclick = () => { data.flipped = !data.flipped; save(); };
$('close').onclick = closeOverlay;
$('back').onclick = back;
$('delete').onclick = () => {
  const { i } = ctx;
  if (!confirm(ports[i].label + 'のホースライン設定を削除しますか？')) return;
  data.lines[i] = emptyLine();
  save();
  closeOverlay();
};
$('overlay').addEventListener('close', () => {
  if (!ctx) return;
  const { key } = ports[ctx.i];
  ctx = null;
  document.querySelector('[data-port="' + key + '"]').focus({ preventScroll: true });
});
$('reset').onclick = () => {
  if (!confirm('すべての設定を初期化しますか？')) return;
  closeValve(false);
  adjustedPressure = 0;
  manualPressure = null;
  delete data.quadraFogLimit;
  delete data.waterSource;
  delete data.suctionHeight;
  delete data.suctionCount;
  delete data.hydrantFlow;
  delete data.hydrantMeterFlow;
  delete data.hydrantStatic;
  delete data.hydrantResidual;
  delete data.tankVolume;
  delete data.draftPressure;
  delete data.draftPressureSource;
  delete data.draftPoint;
  delete data.waterTemperature;
  delete data.equipmentLimits;
  Object.assign(data, { flipped: false, lines: ports.map(emptyLine) });
  save();
};
new ResizeObserver(updateLayout).observe($('lines'));
window.addEventListener('resize', updateLayout);
