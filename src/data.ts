import { DataFrame, FieldType, PanelData } from '@grafana/data';
import { Strings } from './i18n';
import { Health, HouseModel, LitterInfo, NodeInfo, ThInfo } from './types';

/**
 * 패널 쿼리 결과를 화면 모델로 바꾼다.
 *
 * 쿼리는 refId 로 구분한다 (dashboards/house.json 의 targets 와 같은 이름).
 * Prometheus 결과는 instant(table / time_series) 와 range 가 섞여 오므로,
 * 어떤 모양이든 "라벨 + 값" 행으로 펼쳐서 읽는다.
 */

interface Row {
  labels: Record<string, string>;
  value: number;
  /** range 쿼리일 때 시계열 값 전체 */
  series: number[];
}

function rowsOf(frames: DataFrame[]): Row[] {
  const rows: Row[] = [];
  for (const frame of frames) {
    const numberFields = frame.fields.filter((f) => f.type === FieldType.number);
    const stringFields = frame.fields.filter((f) => f.type === FieldType.string);
    for (const nf of numberFields) {
      const values = Array.from(nf.values as ArrayLike<number>).filter((v) => v !== null && !Number.isNaN(v));
      if (nf.labels && Object.keys(nf.labels).length > 0) {
        // time_series 모양: 라벨이 필드에 붙어 있다
        if (values.length) {
          rows.push({ labels: { ...nf.labels }, value: values[values.length - 1], series: values });
        }
        continue;
      }
      if (stringFields.length > 0) {
        // table 모양: 행마다 라벨 컬럼 + Value
        for (let i = 0; i < frame.length; i++) {
          const labels: Record<string, string> = {};
          for (const sf of stringFields) {
            labels[sf.name] = String(sf.values[i]);
          }
          const v = nf.values[i] as number;
          if (v !== null && !Number.isNaN(v)) {
            rows.push({ labels, value: v, series: [v] });
          }
        }
        continue;
      }
      if (values.length) {
        rows.push({ labels: {}, value: values[values.length - 1], series: values });
      }
    }
  }
  return rows;
}

function byRef(data: PanelData): Record<string, Row[]> {
  const groups: Record<string, DataFrame[]> = {};
  for (const frame of data.series) {
    const ref = frame.refId ?? '';
    (groups[ref] ??= []).push(frame);
  }
  const out: Record<string, Row[]> = {};
  for (const [ref, frames] of Object.entries(groups)) {
    out[ref] = rowsOf(frames);
  }
  return out;
}

const first = (rows: Row[] | undefined) => (rows && rows.length ? rows[0].value : undefined);

export function buildModel(data: PanelData): HouseModel {
  const r = byRef(data);

  // ---- 노드 ----
  const nodes = new Map<string, NodeInfo>();
  const node = (name: string) => {
    if (!nodes.has(name)) {
      nodes.set(name, { name, ready: true, problems: [], health: 'ok' });
    }
    return nodes.get(name)!;
  };
  for (const row of r.node_ready ?? []) {
    node(row.labels.node).ready = row.value >= 1;
  }
  for (const row of r.node_cpu ?? []) {
    if (row.labels.nodename) {
      node(row.labels.nodename).cpu = row.value;
    }
  }
  for (const row of r.node_mem ?? []) {
    if (row.labels.nodename) {
      node(row.labels.nodename).mem = row.value;
    }
  }
  for (const row of r.node_pods ?? []) {
    node(row.labels.node).pods = row.value;
  }
  for (const row of r.pod_problems ?? []) {
    if (row.labels.node) {
      node(row.labels.node).problems.push(`${row.labels.namespace}/${row.labels.pod} ${row.labels.reason}`);
    }
  }
  for (const row of r.pod_oom ?? []) {
    if (row.labels.node) {
      node(row.labels.node).problems.push(`${row.labels.namespace}/${row.labels.container} OOMKilled`);
    }
  }
  for (const n of nodes.values()) {
    n.health = !n.ready ? 'bad' : n.problems.length || (n.mem ?? 0) >= 90 ? 'warn' : 'ok';
  }
  // kube-state-metrics 에 노드로 잡힌 호스트만 남긴다 (node-exporter 만 있는 호스트는 뺀다)
  const k8sNodes = new Set((r.node_ready ?? []).map((x) => x.labels.node));
  const nodeList = [...nodes.values()]
    .filter((n) => k8sNodes.size === 0 || k8sNodes.has(n.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  // ---- 화장실 ----
  let litter: LitterInfo | undefined;
  const fullRow = r.litter_full?.[0];
  if (fullRow || r.litter_sand?.length) {
    const history = new Set<number>();
    for (const row of r.litter_clean_history ?? []) {
      row.series.forEach((v) => history.add(Math.round(v)));
    }
    const lastClean = first(r.litter_last_clean);
    if (lastClean) {
      history.add(Math.round(lastClean));
    }
    const dayAgo = Date.now() / 1000 - 86400;
    const full = (first(r.litter_full) ?? 0) >= 1;
    const fault = first(r.litter_fault) ?? 0;
    const online = (first(r.litter_online) ?? 1) >= 1;
    litter = {
      device: fullRow?.labels.device ?? r.litter_sand?.[0]?.labels.device ?? '',
      online,
      full,
      fault,
      faultChangedAt: first(r.litter_fault_changed),
      cleans24h: first(r.litter_cleans_24h),
      lastCleanAt: lastClean,
      state: first(r.litter_state),
      sandKg: first(r.litter_sand),
      cleanHistory: [...history].filter((t) => t >= dayAgo).sort((a, b) => b - a),
      health: !online ? 'idle' : full || fault > 0 ? 'bad' : 'ok',
    };
  }

  // ---- 햄스터 케이지 온습도 ----
  let th: ThInfo | undefined;
  if (r.th?.length) {
    th = { device: r.th[0].labels.device ?? 'T&H' };
    for (const row of r.th) {
      if (row.labels.code === 'temperature') {
        th.temp = row.value;
      } else if (row.labels.code === 'humidity') {
        th.hum = row.value;
      }
    }
    th.battery = r.th_battery?.[0]?.labels.value;
  }

  // ---- 햄스터 (쳇바퀴 센서 연결 전에는 비어 있다) ----
  const rpm = first(r.hamster_rpm);
  const hamster = { connected: rpm !== undefined, rpm, today: first(r.hamster_today), th, health: hamsterHealth(th, rpm) };

  return { nodes: nodeList, litter, hamster };
}

/** 햄스터 적정 환경: 18~28℃, 습도 70% 이하. 15℃ 아래로 오래 있으면 가수면에 빠질 수 있다. */
export const TEMP_OK = [18, 28] as const;
export const HUM_MAX = 70;

function hamsterHealth(th: ThInfo | undefined, rpm: number | undefined): Health {
  if (!th || th.temp === undefined) {
    return rpm !== undefined ? 'ok' : 'idle';
  }
  if (th.temp < 15 || th.temp > 30) {
    return 'bad';
  }
  if (th.temp < TEMP_OK[0] || th.temp > TEMP_OK[1] || (th.hum ?? 0) > HUM_MAX) {
    return 'warn';
  }
  return 'ok';
}

export function serverHealth(m: HouseModel): Health {
  if (!m.nodes.length) {
    return 'idle';
  }
  if (m.nodes.some((n) => n.health === 'bad')) {
    return 'bad';
  }
  return m.nodes.some((n) => n.health === 'warn') ? 'warn' : 'ok';
}

export function ago(t: Strings, epochSec?: number): string {
  if (!epochSec) {
    return '—';
  }
  const s = Math.max(0, Date.now() / 1000 - epochSec);
  if (s < 90) {
    return t.justNow;
  }
  if (s < 3600) {
    return t.minAgo(Math.round(s / 60));
  }
  if (s < 86400) {
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    return t.hourAgo(h, m);
  }
  return t.dayAgo(Math.round(s / 86400));
}

export function clock(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
