/**
 * Chart.js 4 圖表繪製模組（白色專業機構版 + 台股紅漲綠跌配色）
 */

const PALETTE = [
  '#1e3a8a', '#b4822c', '#0284c7', '#059669', '#7c3aed',
  '#d97706', '#e11d48', '#475569', '#0d9488', '#4f46e5',
];

const UP_COLOR = 'rgba(220, 38, 38, 0.84)';
const DOWN_COLOR = 'rgba(5, 150, 105, 0.84)';
const GRID_COLOR = 'rgba(15, 23, 42, 0.08)';
const TICK_COLOR = '#475569';
const LEGEND_COLOR = '#334155';

const instances = new Map();

function resetChart(key, canvas, config) {
  if (instances.has(key)) {
    instances.get(key).destroy();
  }
  const chart = new Chart(canvas.getContext('2d'), config);
  instances.set(key, chart);
  return chart;
}

export function destroyAllCharts() {
  for (const ch of instances.values()) ch.destroy();
  instances.clear();
}

export function renderAllocationChart(canvas, holdings, privacyMask) {
  const sorted = [...holdings].sort((a, b) => b.marketValue - a.marketValue);
  const totalVal = sorted.reduce((s, h) => s + h.marketValue, 0);

  return resetChart('allocation', canvas, {
    type: 'doughnut',
    data: {
      labels: sorted.map((h) => h.name),
      datasets: [{
        data: sorted.map((h) => h.marketValue),
        backgroundColor: sorted.map((_, i) => PALETTE[i % PALETTE.length]),
        borderColor: '#ffffff',
        borderWidth: 2,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '62%',
      plugins: {
        legend: {
          position: 'right',
          labels: { color: LEGEND_COLOR, boxWidth: 11, padding: 12, font: { size: 12 } },
        },
        tooltip: {
          callbacks: {
            label(ctx) {
              const val = ctx.parsed;
              const pct = totalVal > 0 ? ((val / totalVal) * 100).toFixed(1) : '0.0';
              const money = privacyMask ? '••••••' : `NT$ ${Math.round(val).toLocaleString()}`;
              return ` ${ctx.label}: ${money} (${pct}%)`;
            },
          },
        },
      },
    },
  });
}

export function renderPerformanceBarChart(canvas, holdings, mode, privacyMask) {
  const sorted = [...holdings].sort((a, b) =>
    mode === 'return' ? b.returnRate - a.returnRate : b.estPnL - a.estPnL
  );
  const values = sorted.map((h) => (mode === 'return' ? h.returnRate : h.estPnL));

  return resetChart('bar', canvas, {
    type: 'bar',
    data: {
      labels: sorted.map((h) => h.name),
      datasets: [{
        label: mode === 'return' ? '報酬率 (%)' : '預估損益 (NT$)',
        data: values,
        backgroundColor: values.map((v) => (v >= 0 ? UP_COLOR : DOWN_COLOR)),
        borderRadius: 4,
      }],
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label(ctx) {
              const v = ctx.parsed.x;
              if (mode === 'return') return ` ${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
              if (privacyMask) return ' ••••••';
              return ` ${v >= 0 ? '+' : ''}NT$ ${Math.round(v).toLocaleString()}`;
            },
          },
        },
      },
      scales: {
        x: {
          grid: { color: GRID_COLOR },
          ticks: {
            color: TICK_COLOR,
            callback(val) {
              if (mode === 'return') return `${val}%`;
              return privacyMask ? '••' : Number(val).toLocaleString();
            },
          },
        },
        y: {
          grid: { display: false },
          ticks: { color: '#0f172a', font: { size: 12 } },
        },
      },
    },
  });
}

export function renderHistoryChart(canvas, snapshots, mode, privacyMask) {
  const labels = snapshots.map((s) => s.dateLabel);
  let datasets = [];

  if (mode === 'valueCost') {
    datasets = [
      {
        label: '總預估現值',
        data: snapshots.map((s) => s.summary.totalMarketValue),
        borderColor: '#1e3a8a',
        backgroundColor: 'rgba(30, 58, 138, 0.1)',
        fill: true,
        tension: 0.25,
        pointRadius: 4,
      },
      {
        label: '總投入成本',
        data: snapshots.map((s) => s.summary.totalCost),
        borderColor: '#94a3b8',
        borderDash: [5, 5],
        tension: 0.25,
        pointRadius: 3,
      },
    ];
  } else if (mode === 'pnl') {
    datasets = [{
      label: '總預估損益',
      data: snapshots.map((s) => s.summary.totalPnL),
      borderColor: '#dc2626',
      backgroundColor: 'rgba(220, 38, 38, 0.1)',
      fill: true,
      tension: 0.25,
      pointRadius: 4,
    }];
  } else {
    datasets = [{
      label: '總報酬率 (%)',
      data: snapshots.map((s) => s.summary.totalReturnRate),
      borderColor: '#0284c7',
      backgroundColor: 'rgba(2, 132, 199, 0.1)',
      fill: true,
      tension: 0.25,
      pointRadius: 4,
    }];
  }

  return resetChart('history', canvas, {
    type: 'line',
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { labels: { color: LEGEND_COLOR } },
        tooltip: {
          callbacks: {
            label(ctx) {
              const v = ctx.parsed.y;
              if (mode === 'return') return ` ${ctx.dataset.label}: ${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
              if (privacyMask) return ` ${ctx.dataset.label}: ••••••`;
              return ` ${ctx.dataset.label}: NT$ ${Math.round(v).toLocaleString()}`;
            },
          },
        },
      },
      scales: {
        x: { grid: { color: GRID_COLOR }, ticks: { color: TICK_COLOR } },
        y: {
          grid: { color: GRID_COLOR },
          ticks: {
            color: TICK_COLOR,
            callback(v) {
              if (mode === 'return') return `${v}%`;
              return privacyMask ? '••' : Number(v).toLocaleString();
            },
          },
        },
      },
    },
  });
}

export function renderStockHistoryChart(canvas, series) {
  return resetChart('stockHistory', canvas, {
    type: 'line',
    data: {
      labels: series.map((p) => p.dateLabel),
      datasets: [
        {
          label: '市價',
          data: series.map((p) => p.marketPrice),
          borderColor: '#dc2626',
          backgroundColor: 'rgba(220, 38, 38, 0.1)',
          fill: true,
          tension: 0.25,
          pointRadius: 4,
        },
        {
          label: '成交均價',
          data: series.map((p) => p.avgPrice),
          borderColor: '#1e3a8a',
          borderDash: [5, 4],
          tension: 0.25,
          pointRadius: 3,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { labels: { color: LEGEND_COLOR } },
      },
      scales: {
        x: { grid: { color: GRID_COLOR }, ticks: { color: TICK_COLOR } },
        y: { grid: { color: GRID_COLOR }, ticks: { color: TICK_COLOR } },
      },
    },
  });
}
