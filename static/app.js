// Front end for the California Halibut simulator.
//
// Every slider change sends the current slider values to the FastAPI
// endpoints (/api/leslie, /api/schaefer and /api/historical) with fetch(),
// waits for the JSON they return, and redraws the KPI cards, charts, and
// checks table from it.

const SLIDER_IDS = ["fishing_mortality", "size_limit_inches", "steepness", "years", "harvest", "hist_size_limit"];
const LESLIE_FIELDS = ["fishing_mortality", "size_limit_inches", "steepness", "years"];

// A preset only sets the sliders it lists. ca_limit's fishing_mortality is
// filled in at load time with the median F solved from the 1969-2019 catches
// (GET /api/historical-f); it stays null if that request fails.
const PRESETS = {
  unfished:    { fishing_mortality: 0,    size_limit_inches: 22, steepness: 0.9, years: 50,  harvest: 0,      tab: "leslie" },
  ca_limit:    { fishing_mortality: null, size_limit_inches: 22, steepness: 0.9, years: 50,  harvest: 750000, tab: "leslie" },
  overfishing: { fishing_mortality: 0.6,  size_limit_inches: 0,  steepness: 0.9, years: 100, harvest: 750000, tab: "leslie" },
  // harvest: null means 1.5 x the MSY in the latest Schaefer response (K comes from the server's calibration).
  msy_crash:   { fishing_mortality: 0.3,  size_limit_inches: 22, steepness: 0.9, years: 50,  harvest: null,   tab: "schaefer" },
};

const state = { leslie: null, schaefer: null, historical: null, historicalF: null, controller: null, timer: null };

const $ = (id) => document.getElementById(id);
const fmtInt = (n) => Math.round(n).toLocaleString("en-US");
const fmtPct = (x, digits = 0) => `${(100 * x).toFixed(digits)}%`;
const inches = (x) => `${Number(x).toFixed(1).replace(/\.0$/, "")}″`;

const FORMATS = {
  fishing_mortality: (v) => `${v.toFixed(3)} /yr`,
  size_limit_inches: (v) => inches(v),
  steepness: (v) => v.toFixed(2),
  years: (v) => `${v} yr`,
  harvest: (v) => `${fmtInt(v)} lbs/yr`,
  hist_size_limit: (v) => inches(v),
};

// ---------- Talking to the Python API ----------

function readInputs() {
  // Slider ids match the API field names, so this is already the request body.
  return Object.fromEntries(SLIDER_IDS.map((id) => [id, Number($(id).value)]));
}

async function postJSON(url, body, signal) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    // FastAPI puts validation errors (422) in "detail".
    const error = await response.json().catch(() => ({}));
    const detail = Array.isArray(error.detail)
      ? error.detail.map((d) => `${d.loc.at(-1)}: ${d.msg}`).join("; ")
      : response.statusText;
    throw new Error(`${url} returned ${response.status}: ${detail}`);
  }
  return response.json();
}

async function loadHistoricalF() {
  // The "Current CA regulation" preset uses the real historical median F.
  const response = await fetch("/api/historical-f");
  if (!response.ok) throw new Error(`/api/historical-f returned ${response.status}`);
  const f = await response.json();
  state.historicalF = f;
  PRESETS.ca_limit.fishing_mortality = f.median;
  $("preset-hint").textContent =
    `Current CA regulation: 22″ limit at the historical median F = ${f.median.toFixed(3)} ` +
    `(${f.years[0]}–${f.years[1]} hindcast; middle half ${f.p25.toFixed(2)}–${f.p75.toFixed(2)}, ` +
    `full range ${f.min.toFixed(2)}–${f.max.toFixed(2)}).`;
}

async function update() {
  // Cancel any request still in flight, so a slow old response can never
  // overwrite the charts after a newer one has been drawn.
  if (state.controller) state.controller.abort();
  const controller = new AbortController();
  state.controller = controller;

  const inputs = readInputs();
  const leslieBody = Object.fromEntries(LESLIE_FIELDS.map((k) => [k, inputs[k]]));
  const schaeferBody = { harvest: inputs.harvest, years: inputs.years };
  const historicalBody = { size_limit_inches: inputs.hist_size_limit };

  document.querySelector("main").classList.add("loading");
  setStatus("Updating…");
  try {
    const [leslie, schaefer, historical] = await Promise.all([
      postJSON("/api/leslie", leslieBody, controller.signal),
      postJSON("/api/schaefer", schaeferBody, controller.signal),
      postJSON("/api/historical", historicalBody, controller.signal),
    ]);
    state.leslie = leslie;
    state.schaefer = schaefer;
    state.historical = historical;
    render();
    setStatus("");
  } catch (error) {
    if (error.name === "AbortError") return;  // replaced by a newer request
    setStatus(error.message, true);
  } finally {
    if (state.controller === controller) document.querySelector("main").classList.remove("loading");
  }
}

function scheduleUpdate() {
  // Wait until the slider stops moving for 150 ms instead of sending a request
  // for every pixel of the drag.
  clearTimeout(state.timer);
  state.timer = setTimeout(update, 150);
}

function setStatus(message, isError = false) {
  const status = $("status");
  status.textContent = message;
  status.classList.toggle("error", isError);
}

// ---------- Controls ----------

function showSliderValues() {
  for (const id of SLIDER_IDS) {
    document.querySelector(`output[for="${id}"]`).textContent = FORMATS[id](Number($(id).value));
  }
}

function applyPreset(name) {
  const preset = PRESETS[name];
  for (const id of SLIDER_IDS) {
    if (id === "harvest" && preset.harvest === null) {
      if (state.schaefer) $(id).value = 1.5 * state.schaefer.msy;
    } else if (preset[id] !== undefined && preset[id] !== null) {
      $(id).value = preset[id];
    }
  }
  showSliderValues();
  markPreset(name);
  selectTab(preset.tab);
  update();
}

function markPreset(name) {
  document.querySelectorAll("[data-preset]").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.preset === name));
  });
}

function selectTab(tab) {
  document.querySelectorAll("[role=tab]").forEach((button) => {
    const selected = button.dataset.tab === tab;
    button.setAttribute("aria-selected", String(selected));
    $(`tab-${button.dataset.tab}`).hidden = !selected;
  });
  // Plotly cannot measure a hidden div, so resize charts once their tab is visible.
  document.querySelectorAll(`#tab-${tab} .chart`).forEach((chart) => {
    if (chart.data) Plotly.Plots.resize(chart);
  });
}

// ---------- Rendering ----------

function theme() {
  const style = getComputedStyle(document.documentElement);
  const v = (name) => style.getPropertyValue(name).trim();
  return {
    surface: v("--surface-1"), text: v("--text-primary"), text2: v("--text-secondary"),
    muted: v("--text-muted"), grid: v("--grid"), axis: v("--axis"),
    s1: v("--series-1"), s2: v("--series-2"), good: v("--good"), critical: v("--critical"),
  };
}

function layout(t, { xaxis = {}, yaxis = {}, ...rest } = {}) {
  const axis = { gridcolor: t.grid, linecolor: t.axis, zeroline: false, tickfont: { color: t.muted } };
  // On narrow screens the legend wraps onto several rows, so give it a taller top margin.
  const narrow = window.innerWidth < 600;
  return {
    paper_bgcolor: t.surface,
    plot_bgcolor: t.surface,
    font: { family: 'system-ui, -apple-system, "Segoe UI", sans-serif', color: t.text2, size: 12 },
    margin: { l: narrow ? 52 : 64, r: narrow ? 12 : 24, t: narrow ? 84 : 36, b: 48 },
    legend: { orientation: "h", x: 0, y: 1.02, yanchor: "bottom", font: { color: t.text2 } },
    hoverlabel: { bgcolor: t.surface, bordercolor: t.axis, font: { color: t.text } },
    xaxis: { ...axis, ...xaxis },
    yaxis: { ...axis, rangemode: "tozero", ...yaxis },
    ...rest,
  };
}

const PLOT_CONFIG = { responsive: true, displayModeBar: false };

function render() {
  const t = theme();
  renderKpis();
  renderPopulation(t);
  renderAges(t);
  renderSchaefer(t);
  renderProduction(t);
  renderHistoricalSummary();
  renderHistoricalDepletion(t);
  renderHistoricalCatch(t);
  renderHistoricalF(t);
  renderChecks();
}

function badge(kind, text) {
  return `<span class="badge ${kind}">${text}</span>`;
}

function renderKpis() {
  const { leslie, schaefer } = state;
  const limit = leslie.size_limit;
  const indiscriminate = leslie.indiscriminate;
  const unfishedTotal = leslie.unfished_age_distribution.reduce((a, b) => a + b, 0);
  const h = leslie.inputs.steepness;
  const collapseSpr = (1 - h) / (4 * h);

  $("kpi-population").textContent = fmtPct(limit.equilibrium.total_population / unfishedTotal);
  $("kpi-population-sub").textContent =
    `of unfished, ${inches(limit.size_limit_inches)} limit · indiscriminate: ` +
    fmtPct(indiscriminate.equilibrium.total_population / unfishedTotal);

  $("kpi-catch").textContent = fmtInt(limit.equilibrium.catch);
  $("kpi-catch-sub").textContent =
    `fish/yr (${fmtInt(limit.equilibrium.catch_lbs)} lbs/yr) at equilibrium · ` +
    `indiscriminate: ${fmtInt(indiscriminate.equilibrium.catch)}`;

  $("kpi-spr").textContent = fmtPct(limit.equilibrium.spawning_potential_ratio);
  $("kpi-spr-sub").innerHTML =
    (limit.equilibrium.persists ? badge("good", "Persists") : badge("critical", "Collapses")) +
    ` · collapses below ${fmtPct(collapseSpr, 1)}`;

  $("kpi-schaefer").textContent = schaefer.harvest_over_msy.toFixed(2);
  let outcome;
  if (schaefer.crashed) outcome = badge("critical", `Crashes in year ${schaefer.crash_year.toFixed(1)}`);
  else if (schaefer.msy_check.crash_expected) outcome = badge("warning", "Crash after horizon");
  else outcome = badge("good", "Sustainable");
  $("kpi-schaefer-sub").innerHTML = `${outcome} · MSY ${fmtInt(schaefer.msy)} lbs/yr`;

  // Sidebar hints that depend on the response.
  const fished = limit.fished_ages;
  const lastAge = leslie.ages.at(-1);
  $("fished-ages-hint").textContent = fished.length === 0
    ? "No age class reaches this length: nothing is fished."
    : `Fished ages: ${fished[0]}–${lastAge}+ (average length ≥ ${inches(limit.size_limit_inches)}).`;
  $("msy-hint").textContent =
    `MSY = rK/4 = ${fmtInt(schaefer.msy)} lbs/yr (H / MSY = ${schaefer.harvest_over_msy.toFixed(2)}).`;
}

function renderPopulation(t) {
  const { leslie } = state;
  const limit = leslie.size_limit;
  const indiscriminate = leslie.indiscriminate;
  const unfishedTotal = leslie.unfished_age_distribution.reduce((a, b) => a + b, 0);
  const limitName = `${inches(limit.size_limit_inches)} size limit`;
  const hover = "%{y:,.0f} fish<extra>%{fullData.name}</extra>";

  $("population-caption").textContent = limit.size_limit_inches === 0
    ? "The size limit is 0″, so both lines are the same indiscriminate harvest."
    : `Both scenarios use F = ${leslie.inputs.fishing_mortality.toFixed(2)}; only who can be caught differs.`;

  const traces = [
    { x: leslie.years, y: leslie.years.map(() => unfishedTotal), name: "Unfished",
      mode: "lines", line: { color: t.muted, width: 2, dash: "dash" }, hovertemplate: hover },
    { x: leslie.years, y: indiscriminate.total_population, name: "Indiscriminate (0″)",
      mode: "lines", line: { color: t.s2, width: 2 }, hovertemplate: hover },
    { x: leslie.years, y: limit.total_population, name: limitName,
      mode: "lines", line: { color: t.s1, width: 2 }, hovertemplate: hover },
  ];
  Plotly.react("chart-population", traces, layout(t, {
    hovermode: "x unified",
    xaxis: { title: { text: "Year" } },
    yaxis: { title: { text: "Total fish" }, tickformat: "~s" },
  }), PLOT_CONFIG);
}

function renderAges(t) {
  const { leslie } = state;
  const limit = leslie.size_limit;
  const ages = leslie.ages;
  const labels = ages.map((a, i) => (i === ages.length - 1 ? `${a}+` : String(a)));
  const bar = (y, name, color) => ({
    type: "bar", x: ages, y, name,
    marker: { color, line: { color: t.surface, width: 1 } },
    hovertemplate: `Age %{x}: %{y:,.0f} fish<extra>${name}</extra>`,
  });

  const traces = [
    bar(limit.age_distribution.final, `${inches(limit.size_limit_inches)} size limit`, t.s1),
    bar(leslie.indiscriminate.age_distribution.final, "Indiscriminate (0″)", t.s2),
    { x: ages, y: leslie.unfished_age_distribution, name: "Unfished survivorship",
      mode: "lines+markers", line: { color: t.muted, width: 2, dash: "dash" },
      marker: { size: 8, color: t.muted, line: { color: t.surface, width: 2 } },
      hovertemplate: "Age %{x}: %{y:,.0f} fish<extra>Unfished</extra>" },
  ];

  // Dashed line between the last protected age and the first fished age.
  const shapes = [];
  const annotations = [];
  const firstFished = limit.fished_ages[0];
  if (firstFished !== undefined && firstFished > ages[0]) {
    shapes.push({ type: "line", xref: "x", yref: "paper", x0: firstFished - 0.5, x1: firstFished - 0.5,
                  y0: 0, y1: 1, line: { color: t.text2, width: 1, dash: "dot" } });
    annotations.push({ xref: "x", yref: "paper", x: firstFished - 0.5, y: 1, xanchor: "left", yanchor: "top",
                       text: ` ${inches(limit.size_limit_inches)} limit: fished →`, showarrow: false,
                       font: { color: t.text2, size: 11 } });
  }

  Plotly.react("chart-ages", traces, layout(t, {
    barmode: "group", bargap: 0.25, bargroupgap: 0.08, barcornerradius: 4,
    hovermode: "closest", shapes, annotations,
    xaxis: { title: { text: "Age (years)" }, tickvals: ages, ticktext: labels },
    yaxis: { title: { text: "Fish" }, tickformat: "~s" },
  }), PLOT_CONFIG);
}

function referenceLine(t, y, text) {
  return {
    shape: { type: "line", xref: "paper", x0: 0, x1: 1, y0: y, y1: y, line: { color: t.muted, width: 1, dash: "dash" } },
    annotation: { xref: "paper", x: 1, y, xanchor: "right", yanchor: "bottom", text, showarrow: false,
                  font: { color: t.text2, size: 11 } },
  };
}

function renderSchaefer(t) {
  const { schaefer } = state;
  const K = schaefer.inputs.carrying_capacity;
  const lines = [referenceLine(t, schaefer.population_at_msy, "K/2: population at MSY")];
  if (schaefer.equilibria.stable !== null && schaefer.inputs.harvest > 0) {
    lines.push(referenceLine(t, schaefer.equilibria.stable, "Stable equilibrium"));
    lines.push(referenceLine(t, schaefer.equilibria.tipping_point, "Tipping point"));
  }

  const traces = [
    { x: schaefer.time, y: schaefer.population, name: "Population P", mode: "lines",
      line: { color: t.s1, width: 2 }, hovertemplate: "Year %{x:.1f}: %{y:,.0f} lbs<extra></extra>" },
  ];
  if (schaefer.crashed) {
    traces.push({ x: [schaefer.crash_year], y: [0], name: "Crash", mode: "markers",
                  marker: { size: 10, color: t.critical, line: { color: t.surface, width: 2 } },
                  hovertemplate: "Crash at year %{x:.1f}<extra></extra>" });
  }

  Plotly.react("chart-schaefer", traces, layout(t, {
    showlegend: false,
    hovermode: "x",
    shapes: lines.map((l) => l.shape),
    annotations: lines.map((l) => l.annotation),
    xaxis: { title: { text: "Year" }, range: [0, schaefer.inputs.years] },
    yaxis: { title: { text: "Spawning biomass P (lbs)" }, tickformat: "~s",
             range: [0, 1.05 * Math.max(K, ...schaefer.population)] },
  }), PLOT_CONFIG);
}

function renderProduction(t) {
  const { schaefer } = state;
  const r = schaefer.inputs.growth_rate;
  const K = schaefer.inputs.carrying_capacity;
  const H = schaefer.inputs.harvest;
  const P = Array.from({ length: 201 }, (_, i) => (K * i) / 200);
  const production = P.map((p) => r * p * (1 - p / K));

  const traces = [
    { x: P, y: production, name: "Surplus production rP(1 − P/K)", mode: "lines",
      line: { color: t.s1, width: 2 }, hovertemplate: "P = %{x:,.0f} lbs: %{y:,.0f} lbs/yr<extra>Production</extra>" },
    { x: [0, K], y: [H, H], name: `Harvest H = ${fmtInt(H)}`, mode: "lines",
      line: { color: t.s2, width: 2 }, hovertemplate: "H = %{y:,.0f} lbs/yr<extra></extra>" },
  ];
  const equilibria = [schaefer.equilibria.stable, schaefer.equilibria.tipping_point].filter((p) => p !== null);
  if (equilibria.length && H > 0) {
    traces.push({ x: equilibria, y: equilibria.map(() => H), name: "Equilibria (production = H)",
                  mode: "markers", marker: { size: 9, color: t.text, line: { color: t.surface, width: 2 } },
                  hovertemplate: "Equilibrium at P = %{x:,.0f}<extra></extra>" });
  }
  const msy = referenceLine(t, schaefer.msy, `MSY = rK/4 = ${fmtInt(schaefer.msy)}`);

  Plotly.react("chart-production", traces, layout(t, {
    hovermode: "closest",
    shapes: [msy.shape],
    annotations: [{ ...msy.annotation, xanchor: "left", x: 0 }],
    xaxis: { title: { text: "Spawning biomass P (lbs)" }, tickformat: "~s" },
    yaxis: { title: { text: "Pounds per year" }, tickformat: "~s",
             range: [0, 1.15 * Math.max(schaefer.msy, H)] },
  }), PLOT_CONFIG);
}

// ---------- Historical tab ----------

function fishedAgesText(fishedAges, size) {
  const lastAge = state.leslie.ages.at(-1);
  return fishedAges.length === 0
    ? "No age class reaches this length: nothing can be caught, so every year collapses."
    : `Fished ages: ${fishedAges[0]}–${lastAge}+ (average length ≥ ${inches(size)}).`;
}

function describeRun(run) {
  const collapses = run.collapse_years.length;
  return `ends at ${fmtPct(run.final_depletion, 1)} of unfished (lowest ${fmtPct(run.lowest_depletion, 1)}), ` +
    `${collapses === 0 ? "no collapse years" : `${collapses} collapse year${collapses === 1 ? "" : "s"}`}, ` +
    `took ${fmtPct(run.catch_taken_share, 1)} of the reported catch`;
}

function renderHistoricalSummary() {
  const { historical } = state;
  const scenario = historical.scenario;
  const c = historical.calibration;
  $("hist-fished-hint").textContent = fishedAgesText(scenario.fished_ages, scenario.size_limit_inches);
  let text = `Historical 22″ limit: ${describeRun(historical.baseline)}.`;
  if (scenario.size_limit_inches !== historical.baseline.size_limit_inches) {
    text += ` ${inches(scenario.size_limit_inches)} limit: ${describeRun(scenario)}.`;
    if (scenario.catch_taken_share < 0.999) {
      text += " Its legal-size fish could not supply the full reported catch, so it is not a like-for-like" +
        " comparison with history.";
    }
  }
  $("hist-summary").textContent = text;
  $("hist-calibration").textContent =
    `Calibrated R₀ = ${fmtInt(c.unfished_recruits)} age-1 fish/yr; unfished spawning output ` +
    `${fmtInt(c.unfished_spawning_output / 1e9)} billion eggs/yr (spawning biomass ` +
    `${fmtInt(c.unfished_spawning_biomass_lbs)} lbs); the 1969 stock is the equilibrium under a constant ` +
    `F = ${c.initial_fishing_mortality.toFixed(3)}.`;
}

// Shade each collapse year of a run as a light red band.
function collapseBands(t, years) {
  return years.map((y) => ({
    type: "rect", xref: "x", yref: "paper", x0: y - 0.5, x1: y + 0.5, y0: 0, y1: 1,
    fillcolor: t.critical, opacity: 0.12, line: { width: 0 }, layer: "below",
  }));
}

function historicalNames() {
  const { historical } = state;
  const same = historical.scenario.size_limit_inches === historical.baseline.size_limit_inches;
  return { same, baseline: "Historical 22″ limit", scenario: `Replay: ${inches(historical.scenario.size_limit_inches)} limit` };
}

function renderHistoricalDepletion(t) {
  const { historical } = state;
  const names = historicalNames();
  const c = historical.calibration;
  const hover = "%{x}: %{y:.1%}<extra>%{fullData.name}</extra>";

  $("hist-depletion-caption").textContent =
    `Spawning output (eggs per year) at the start of each year; ${historical.depletion_years.at(-1)} is the stock after the ` +
    `${historical.years.at(-1)} catch.` +
    (names.same ? " Move the slider to compare another size limit with the historical 22″ limit." : "");

  const traces = [
    { x: historical.depletion_years, y: historical.baseline.depletion, name: names.baseline,
      mode: "lines", line: { color: t.text2, width: 2 }, hovertemplate: hover },
  ];
  if (!names.same) {
    traces.push({ x: historical.depletion_years, y: historical.scenario.depletion, name: names.scenario,
                  mode: "lines", line: { color: t.s1, width: 2 }, hovertemplate: hover });
  }
  const start = referenceLine(t, c.initial_depletion, "25%: 1969 start (CDFW Fig. 2)");
  const target = referenceLine(t, c.target_final_depletion, "23.5%: CDFW 2019 estimate");
  target.annotation.yanchor = "top";

  Plotly.react("chart-hist-depletion", traces, layout(t, {
    hovermode: "x unified",
    shapes: [start.shape, target.shape, ...collapseBands(t, historical.scenario.collapse_years)],
    annotations: [start.annotation, target.annotation],
    xaxis: { title: { text: "Year" } },
    yaxis: { title: { text: "% of unfished spawning output" }, tickformat: ".0%" },
  }), PLOT_CONFIG);
}

function renderHistoricalCatch(t) {
  const { historical } = state;
  const names = historicalNames();
  const traces = [
    { type: "bar", x: historical.years, y: historical.historical_catch_lbs, name: "Reported catch",
      marker: { color: t.axis }, hovertemplate: "%{x}: %{y:,.0f} lbs<extra>Reported</extra>" },
    { x: historical.years, y: historical.scenario.catch_lbs, mode: "lines",
      name: `Catch taken, ${names.same ? names.baseline : names.scenario}`,
      line: { color: names.same ? t.text2 : t.s1, width: 2 },
      hovertemplate: "%{x}: %{y:,.0f} lbs<extra>Taken</extra>" },
  ];
  Plotly.react("chart-hist-catch", traces, layout(t, {
    hovermode: "x unified", bargap: 0.15,
    shapes: collapseBands(t, historical.scenario.collapse_years),
    xaxis: { title: { text: "Year" } },
    yaxis: { title: { text: "Pounds per year" }, tickformat: "~s" },
  }), PLOT_CONFIG);
}

function renderHistoricalF(t) {
  const { historical } = state;
  const names = historicalNames();
  const hover = "%{x}: F = %{y:.3f}<extra>%{fullData.name}</extra>";
  const traces = [
    { x: historical.years, y: historical.baseline.fishing_mortality, name: names.baseline,
      mode: "lines+markers", marker: { size: 4 }, line: { color: t.text2, width: 2 }, hovertemplate: hover },
  ];
  if (!names.same) {
    traces.push({ x: historical.years, y: historical.scenario.fishing_mortality, name: names.scenario,
                  mode: "lines+markers", marker: { size: 4 }, line: { color: t.s1, width: 2 }, hovertemplate: hover });
  }
  const median = historical.historical_f.median;
  Plotly.react("chart-hist-f", traces, layout(t, {
    hovermode: "x unified",
    shapes: [
      // On a log axis Plotly places shapes and annotations by log10 of the value.
      { type: "line", xref: "paper", x0: 0, x1: 1, y0: Math.log10(median), y1: Math.log10(median),
        line: { color: t.muted, width: 1, dash: "dash" } },
      ...collapseBands(t, historical.scenario.collapse_years),
    ],
    annotations: [{ xref: "paper", x: 0, y: Math.log10(median), xanchor: "left", yanchor: "bottom",
                    text: `historical median F = ${median.toFixed(3)}`, showarrow: false,
                    font: { color: t.text2, size: 11 } }],
    xaxis: { title: { text: "Year" } },
    yaxis: { title: { text: "Fishing mortality F (per year)" }, type: "log", rangemode: "normal" },
  }), PLOT_CONFIG);
}

function renderChecks() {
  const { leslie, schaefer, historical } = state;
  const c = leslie.checks;
  const close = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
  const pass = (ok) => (ok ? badge("good", "Pass") : badge("critical", "Fail"));
  const rows = [];

  rows.push(["Unfished Leslie eigenvalue", "Tuned egg survival makes λ = 1 with F = 0",
             "1", c.unfished_eigenvalue.toFixed(10), pass(close(c.unfished_eigenvalue, 1))]);
  rows.push(["Egg survival", "Bisection vs. hand-derived 1 / (eggs per recruit)",
             c.analytic_egg_survival.toExponential(6), c.tuned_egg_survival.toExponential(6),
             pass(close(c.tuned_egg_survival, c.analytic_egg_survival, 1e-6))]);
  rows.push(["Stable age distribution", "Eigenvector vs. survivorship curve l(a) = exp(−ΣM)",
             "max difference 0", c.survivorship_curve.max_difference.toExponential(2),
             pass(c.survivorship_curve.max_difference < 1e-6)]);
  rows.push(["Beverton–Holt steepness", "R(0.2 E₀) / R₀ should equal h",
             c.steepness.expected.toFixed(4), c.steepness.model.toFixed(4),
             pass(close(c.steepness.model, c.steepness.expected))]);

  const limit = leslie.size_limit;
  const gap = limit.final_vs_equilibrium;
  const finalTotal = limit.total_population.at(-1);
  if (gap === null) {
    rows.push(["Simulation vs. analytic equilibrium", `${inches(limit.size_limit_inches)} limit; equilibrium is 0`,
               "0 fish", `${fmtInt(finalTotal)} fish in year ${leslie.inputs.years}`,
               finalTotal < 1 ? badge("good", "Pass") : badge("warning", "Still declining")]);
  } else {
    rows.push(["Simulation vs. analytic equilibrium", `${inches(limit.size_limit_inches)} limit, final year`,
               "within 1%", fmtPct(gap, 2),
               Math.abs(gap) < 0.01 ? badge("good", "Pass") : badge("warning", "Not settled yet")]);
  }

  const check = schaefer.msy_check;
  let result;
  if (check.crash_expected === check.crashed_within_horizon) result = badge("good", "Pass");
  else if (check.crash_expected) result = badge("warning", "Crash beyond horizon");
  else result = badge("critical", "Fail");
  rows.push(["Schaefer MSY prediction", "Crash iff H > rK/4 or P₀ below the tipping point",
             check.crash_expected ? "crash" : "no crash",
             check.crashed_within_horizon ? `crash (year ${schaefer.crash_year.toFixed(1)})` : "no crash",
             result]);

  const calibration = historical.calibration;
  const final = historical.baseline.final_depletion;
  rows.push(["R₀ calibration",
             `Historical 22″ hindcast ends at the CDFW 2019 estimate (R₀ = ${fmtInt(calibration.unfished_recruits)})`,
             fmtPct(calibration.target_final_depletion, 2), fmtPct(final, 4),
             pass(close(final, calibration.target_final_depletion))]);
  for (const [label, run] of [["historical 22″", historical.baseline],
                              [`replay ${inches(historical.scenario.size_limit_inches)}`, historical.scenario]]) {
    const sc = run.self_check;
    const skipped = run.collapse_years.length ? `; ${run.collapse_years.length} collapse years skipped` : "";
    rows.push([`Catch reconstruction (${label})`, `Solved F fed back into catch_in_lbs() vs. the CSV${skipped}`,
               "relative error < 1e-6", sc.passed ? `max ${sc.max_error.toExponential(1)}` : sc.message,
               pass(sc.passed)]);
  }

  $("checks-body").innerHTML = rows.map(([name, detail, expected, model, status]) =>
    `<tr><td>${name}<span class="detail">${detail}</span></td><td>${expected}</td><td>${model}</td><td>${status}</td></tr>`
  ).join("");
}

// ---------- Wiring ----------

for (const id of SLIDER_IDS) {
  $(id).addEventListener("input", () => {
    showSliderValues();
    markPreset(null);
    scheduleUpdate();
  });
}
document.querySelectorAll("[data-preset]").forEach((button) => {
  button.addEventListener("click", () => applyPreset(button.dataset.preset));
});
document.querySelectorAll("[role=tab]").forEach((button) => {
  button.addEventListener("click", () => selectTab(button.dataset.tab));
});
// Redraw charts in the new colors when the system switches light/dark mode.
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (state.leslie) render();
});
// Redraw with the other legend margin when the window crosses the narrow-screen width.
matchMedia("(max-width: 599px)").addEventListener("change", () => {
  if (state.leslie) render();
});

showSliderValues();
loadHistoricalF()
  .then(() => applyPreset("ca_limit"))
  .catch((error) => {
    // Still draw the page with the slider defaults, and say why the preset is missing.
    setStatus(`${error.message}; the Current CA regulation preset needs the historical F.`, true);
    update();
  });
