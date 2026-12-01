import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PanelProps } from '@grafana/data';
import { css, cx } from '@emotion/css';
import { HouseOptions, Health, HouseModel, RoomKey } from '../types';
import { ago, buildModel, clock, HUM_MAX, serverHealth, TEMP_OK } from '../data';
import { resolveLang, strings, Strings } from '../i18n';
import { HouseScene } from '../scene/HouseScene';

/**
 * 집 도면 패널.
 * 3D 는 HouseScene 이 그리고, 여기서는 오버레이(상단 칩, 호버 툴팁, 상세 패널)를 실데이터로 그린다.
 * 장면이 밤의 집이라 Grafana 테마와 관계없이 어두운 오버레이를 쓴다.
 * 글자는 i18n.ts 사전에서 가져온다(패널 옵션 language, 기본은 Grafana 사용자 언어).
 */

type View = RoomKey | 'home';
type Props = PanelProps<HouseOptions>;

const C = {
  panel: 'rgba(20, 25, 33, 0.88)',
  line: 'rgba(150, 170, 200, 0.18)',
  fg: '#e9edf3',
  muted: '#8d98a8',
  lamp: '#ffb86b',
  server: '#8f7dff',
  ok: '#4fd1a5',
  warn: '#f5b94a',
  bad: '#ff6b6b',
};
const healthColor = (h: Health) => (h === 'bad' ? C.bad : h === 'warn' ? C.warn : h === 'idle' ? C.muted : C.ok);

const s = {
  root: css({ position: 'relative', overflow: 'hidden', color: C.fg, fontVariantNumeric: 'tabular-nums' }),
  stage: css({ position: 'absolute', inset: 0 }),
  top: css({
    position: 'absolute', top: 0, left: 0, right: 0, padding: '10px 12px', display: 'flex', gap: 8, flexWrap: 'wrap',
    alignItems: 'center', background: 'linear-gradient(to bottom, rgba(13,17,23,0.9), rgba(13,17,23,0))', pointerEvents: 'none',
  }),
  title: css({ fontSize: 18, fontWeight: 600, marginRight: 6 }),
  chip: css({
    pointerEvents: 'auto', display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 12, padding: '5px 10px',
    borderRadius: 999, background: 'rgba(30,37,48,0.85)', border: `1px solid ${C.line}`, color: C.fg, cursor: 'pointer',
    '&:hover, &:focus-visible': { borderColor: C.lamp, outline: 'none' },
  }),
  dot: css({ width: 8, height: 8, borderRadius: '50%', flex: 'none' }),
  stamp: css({ marginLeft: 'auto', fontSize: 11, color: C.muted }),
  tip: css({
    position: 'absolute', zIndex: 3, pointerEvents: 'none', minWidth: 200, maxWidth: 250, background: C.panel,
    border: `1px solid ${C.line}`, borderRadius: 10, padding: '10px 12px', transform: 'translate(-50%, calc(-100% - 16px))',
    boxShadow: '0 10px 30px rgba(0,0,0,0.45)', h4: { margin: '0 0 6px', fontSize: 15, display: 'flex', gap: 8, alignItems: 'center' },
  }),
  dl: css({ margin: 0, display: 'grid', gridTemplateColumns: '1fr auto', gap: '4px 12px', fontSize: 12, dt: { color: C.muted }, dd: { margin: 0, textAlign: 'right' } }),
  go: css({ marginTop: 8, fontSize: 11, color: C.lamp }),
  side: css({
    position: 'absolute', zIndex: 2, top: 52, right: 12, bottom: 12, width: 'min(330px, calc(100% - 24px))', overflowY: 'auto',
    background: C.panel, border: `1px solid ${C.line}`, borderRadius: 14, padding: 16, transition: 'transform .45s cubic-bezier(.2,.8,.2,1)',
    h3: { margin: 0, fontSize: 20, display: 'flex', gap: 8, alignItems: 'center' },
  }),
  sideNarrow: css({ top: 'auto', left: 12, width: 'auto', height: '52%' }),
  sub: css({ color: C.muted, fontSize: 12, margin: '2px 0 12px' }),
  kpis: css({ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 10 }),
  kpi: css({ background: 'rgba(255,255,255,0.03)', border: `1px solid ${C.line}`, borderRadius: 9, padding: '8px 10px', b: { display: 'block', fontSize: 19, fontWeight: 500 }, small: { color: C.muted, fontSize: 11 } }),
  kpiBad: css({ borderColor: 'rgba(255,107,107,0.5)', background: 'rgba(255,107,107,0.08)' }),
  kpiWarn: css({ borderColor: 'rgba(245,185,74,0.5)', background: 'rgba(245,185,74,0.07)' }),
  label: css({ fontSize: 10.5, letterSpacing: 1.2, color: C.muted, textTransform: 'uppercase', margin: '14px 0 6px' }),
  rows: css({ display: 'grid', gap: 5 }),
  row: css({
    all: 'unset', boxSizing: 'border-box', display: 'grid', gridTemplateColumns: 'auto 1fr auto', gap: 8, alignItems: 'center', fontSize: 12.5,
    padding: '7px 9px', borderRadius: 8, background: 'rgba(255,255,255,0.025)', border: '1px solid transparent', cursor: 'pointer',
    '&:focus-visible': { borderColor: C.lamp },
  }),
  rowSel: css({ borderColor: C.server, background: 'rgba(143,125,255,0.1)' }),
  num: css({ color: C.muted, fontSize: 11.5 }),
  bar: css({ height: 5, borderRadius: 3, background: 'rgba(255,255,255,0.07)', overflow: 'hidden', marginTop: 4, i: { display: 'block', height: '100%', borderRadius: 3 } }),
  events: css({ display: 'grid', gap: 6, fontSize: 12.5, div: { display: 'grid', gridTemplateColumns: '46px 1fr', gap: 8 }, time: { color: C.muted, fontSize: 11.5 } }),
  note: css({ color: C.muted, fontSize: 11.5, lineHeight: 1.6, marginTop: 12 }),
  back: css({
    position: 'absolute', zIndex: 2, left: 12, bottom: 12, fontSize: 13, color: C.fg, background: 'rgba(30,37,48,0.92)',
    border: `1px solid ${C.line}`, padding: '8px 14px', borderRadius: 999, cursor: 'pointer',
    '&:hover, &:focus-visible': { borderColor: C.lamp, outline: 'none' },
  }),
  hint: css({
    position: 'absolute', left: '50%', bottom: 12, transform: 'translateX(-50%)', fontSize: 12, color: C.muted,
    background: 'rgba(20,25,33,0.7)', padding: '6px 12px', borderRadius: 999, border: `1px solid ${C.line}`, whiteSpace: 'nowrap', pointerEvents: 'none',
  }),
  loading: css({
    position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: C.muted, fontSize: 13, background: '#0d1117', zIndex: 4,
    transition: 'opacity .5s ease', pointerEvents: 'none',
  }),
  later: css({ fontSize: 10.5, color: C.warn, border: '1px solid rgba(245,185,74,0.4)', borderRadius: 5, padding: '0 5px', marginLeft: 6 }),
};


const Dot = ({ h }: { h: Health }) => (
  <i className={s.dot} style={{ background: healthColor(h), boxShadow: h === 'idle' ? 'none' : `0 0 8px ${healthColor(h)}` }} />
);
const fmt = (v: number | undefined, d = 0, unit = '') => (v === undefined ? '—' : `${v.toFixed(d)}${unit}`);
const outTemp = (v?: number) => v !== undefined && (v < TEMP_OK[0] || v > TEMP_OK[1]);
const hamsterChip = (t: Strings, h: HouseModel['hamster']) =>
  h.connected ? `${fmt(h.rpm)} rpm` : h.th ? `${fmt(h.th.temp, 1, '℃')} · ${fmt(h.th.hum, 0, '%')}` : t.noData;
const Bar = ({ v }: { v?: number }) => (
  <div className={s.bar}>
    <i style={{ width: `${Math.min(100, v ?? 0)}%`, background: (v ?? 0) >= 90 ? C.bad : (v ?? 0) >= 80 ? C.warn : C.ok }} />
  </div>
);
const podSum = (m: HouseModel) => m.nodes.reduce((a, n) => a + (n.pods ?? 0), 0);

function TipBody({ k, m, t }: { k: RoomKey; m: HouseModel; t: Strings }) {
  if (k === 'server') {
    const warn = m.nodes.filter((n) => n.health !== 'ok');
    return (
      <>
        <h4><Dot h={serverHealth(m)} />{t.server}</h4>
        <dl className={s.dl}>
          <dt>{t.nodes}</dt><dd>{t.nodesN(m.nodes.length)}</dd>
          <dt>{t.pods}</dt><dd>{podSum(m)}</dd>
          <dt>{t.attention}</dt><dd>{warn.map((n) => n.name).join(', ') || t.none}</dd>
        </dl>
        <div className={s.go}>{t.goServer}</div>
      </>
    );
  }
  if (k === 'litter') {
    const l = m.litter;
    return (
      <>
        <h4><Dot h={l?.health ?? 'idle'} />{t.litter}</h4>
        <dl className={s.dl}>
          <dt>{t.bin}</dt><dd style={{ color: l?.full ? C.bad : undefined }}>{l ? (l.full ? t.full : t.ok) : '—'}</dd>
          <dt>{t.cleans24h}</dt><dd>{l?.cleans24h === undefined ? '—' : t.cleansN(fmt(l.cleans24h))}</dd>
          <dt>{t.lastClean}</dt><dd>{ago(t, l?.lastCleanAt)}</dd>
        </dl>
        <div className={s.go}>{t.goLitter}</div>
      </>
    );
  }
  const h = m.hamster;
  return (
    <>
      <h4><Dot h={h.health} />{t.hamster}</h4>
      <dl className={s.dl}>
        <dt>{t.tempHum}</dt><dd>{fmt(h.th?.temp, 1, '℃')} · {fmt(h.th?.hum, 0, '%')}</dd>
        <dt>{t.wheel}</dt><dd>{h.connected ? fmt(h.rpm, 0, ' rpm') : t.planned}</dd>
        <dt>{t.wheelToday}</dt><dd>{h.connected ? fmt(h.today, 0) : '—'}</dd>
      </dl>
      <div className={s.go}>{t.goHamster}</div>
    </>
  );
}

export const HousePanel: React.FC<Props> = ({ data, width, height, options }) => {
  const stageRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<HouseScene | null>(null);
  const [hover, setHover] = useState<RoomKey | null>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const [view, setView] = useState<View>('home');
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [sel, setSel] = useState(0);
  const model = useMemo(() => buildModel(data), [data]);
  const t = useMemo(() => strings(resolveLang(options.language)), [options.language]);
  const narrow = width < 640;

  useEffect(() => {
    const scene = new HouseScene(stageRef.current!, {
      onHover: (k) => {
        setHover(k);
        setAnchor(k ? scene.anchorOf(k) : null);
      },
      onViewChange: (v, b) => {
        setView(v);
        setBusy(b);
      },
      onNodeClick: (i) => setSel(i),
      onReady: () => setReady(true),
    });
    sceneRef.current = scene;
    return () => {
      scene.dispose();
      sceneRef.current = null;
    };
  }, []);

  useEffect(() => sceneRef.current?.resize(width, height), [width, height]);
  useEffect(() => sceneRef.current?.setModel(model), [model]);
  useEffect(() => sceneRef.current?.setLabels(t), [t]);

  // 문제 있는 노드를 먼저 고른다
  useEffect(() => {
    const i = model.nodes.findIndex((n) => n.health !== 'ok');
    setSel(i >= 0 ? i : 0);
  }, [model.nodes.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const enter = (k: RoomKey) => sceneRef.current?.enter(k);
  const updated = data.timeRange?.to ? clock(data.timeRange.to.valueOf() / 1000) : '';
  const sh = serverHealth(model);
  const l = model.litter;
  const showSide = view !== 'home' && !busy;
  const warnN = model.nodes.filter((n) => n.health !== 'ok').length;

  return (
    <div className={s.root} style={{ width, height }}>
      <div ref={stageRef} className={s.stage} aria-label={t.sceneLabel} />
      <div className={s.loading} style={{ opacity: ready ? 0 : 1 }} aria-hidden={ready}>{t.loading}</div>

      <div className={s.top}>
        <span className={s.title}>{options.title || t.title}</span>
        <button type="button" className={s.chip} onClick={() => enter('server')}>
          <Dot h={sh} />{t.chipServer(sh === 'ok' ? 0 : warnN)}
        </button>
        <button type="button" className={s.chip} onClick={() => enter('litter')}>
          <Dot h={l?.health ?? 'idle'} />{t.chipLitter(!l ? t.noData : l.full ? t.full : l.fault > 0 ? t.fault : t.ok)}
        </button>
        <button type="button" className={s.chip} onClick={() => enter('hamster')}>
          <Dot h={model.hamster.health} />{t.chipHamster(hamsterChip(t, model.hamster))}
        </button>
        {updated && <span className={s.stamp}>{t.basis(updated)}</span>}
      </div>

      {view === 'home' && hover && anchor && (
        <div className={s.tip} style={{ left: Math.max(130, Math.min(width - 130, anchor.x)), top: Math.max(190, anchor.y) }}>
          <TipBody k={hover} m={model} t={t} />
        </div>
      )}
      {view === 'home' && !busy && ready && <div className={s.hint}>{t.hint}</div>}

      {showSide && (
        <aside className={cx(s.side, narrow && s.sideNarrow)} aria-live="polite">
          {view === 'server' && <ServerDetail m={model} t={t} sel={sel} onSel={(i) => { setSel(i); sceneRef.current?.focusNode(i); }} />}
          {view === 'litter' && <LitterDetail m={model} t={t} />}
          {view === 'hamster' && <HamsterDetail m={model} t={t} />}
        </aside>
      )}
      {showSide && (
        <button type="button" className={s.back} onClick={() => sceneRef.current?.leave()}>{t.back}</button>
      )}
    </div>
  );
};

function ServerDetail({ m, t, sel, onSel }: { m: HouseModel; t: Strings; sel: number; onSel: (i: number) => void }) {
  const n = m.nodes[sel];
  const warn = m.nodes.filter((x) => x.health !== 'ok').length;
  return (
    <>
      <h3><Dot h={serverHealth(m)} />{t.serverRoom}</h3>
      <p className={s.sub}>{t.serverSub(m.nodes.length)}</p>
      <div className={s.kpis}>
        <div className={s.kpi}><b>{podSum(m)}</b><small>{t.runningPods}</small></div>
        <div className={cx(s.kpi, warn > 0 && s.kpiWarn)}><b>{warn}</b><small>{t.warnNodes}</small></div>
      </div>
      {n && (
        <>
          <div className={s.label}>{t.selectedNode}</div>
          <div className={cx(s.kpi, n.health === 'warn' && s.kpiWarn, n.health === 'bad' && s.kpiBad)}>
            <b style={{ fontSize: 15 }}>{n.name}</b>
            <small>{n.ready ? 'Ready' : 'NotReady'} · {t.pods} {fmt(n.pods)}</small>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 8, fontSize: 12 }}>
              <div>CPU <span className={s.num}>{fmt(n.cpu, 0, '%')}</span><Bar v={n.cpu} /></div>
              <div>{t.memory} <span className={s.num}>{fmt(n.mem, 0, '%')}</span><Bar v={n.mem} /></div>
            </div>
            {n.problems.length > 0 && (
              <div className={s.events} style={{ marginTop: 8 }}>
                {n.problems.map((p) => <div key={p}><time>⚠</time><span>{p}</span></div>)}
              </div>
            )}
          </div>
        </>
      )}
      <div className={s.label}>{t.nodes}</div>
      <div className={s.rows}>
        {m.nodes.map((x, i) => (
          <button type="button" key={x.name} className={cx(s.row, i === sel && s.rowSel)} onClick={() => onSel(i)}>
            <Dot h={x.health} /><span>{x.name}</span><span className={s.num}>mem {fmt(x.mem, 0, '%')}</span>
          </button>
        ))}
      </div>
      <p className={s.note}>{t.serverNote}</p>
    </>
  );
}

function LitterDetail({ m, t }: { m: HouseModel; t: Strings }) {
  const l = m.litter;
  if (!l) {
    return (
      <>
        <h3><Dot h="idle" />{t.litter}</h3>
        <p className={s.sub}>{t.litterNoData}</p>
      </>
    );
  }
  const working = l.state === 3 ? t.stCleaning : l.state === 1 || l.state === 2 ? t.stCat : t.stIdle;
  return (
    <>
      <h3><Dot h={l.health} />{t.litter}</h3>
      <p className={s.sub}>{l.device || t.litter} · {l.online ? working : t.offline}</p>
      <div className={s.kpis}>
        <div className={cx(s.kpi, l.full && s.kpiBad)}>
          <b>{l.full ? t.full : t.ok}</b><small>{t.bin}{l.full ? t.binSince(ago(t, l.faultChangedAt)) : ''}</small>
        </div>
        <div className={s.kpi}><b>{l.cleans24h === undefined ? '—' : t.cleansN(fmt(l.cleans24h))}</b><small>{t.cleans24h}</small></div>
        <div className={s.kpi}><b>{ago(t, l.lastCleanAt)}</b><small>{t.lastClean}</small></div>
        <div className={s.kpi}><b>{fmt(l.sandKg, 2, 'kg')}</b><small>{t.sand}</small></div>
      </div>
      {l.fault > 0 && <div className={cx(s.kpi, s.kpiBad)}><b>{t.faultSignal(l.fault)}</b><small>{t.faultLegend}</small></div>}
      <div className={s.label}>{t.todayCleans}</div>
      <div className={s.events}>
        {l.cleanHistory.length === 0 && <div><time>—</time><span>{t.noCleans}</span></div>}
        {l.cleanHistory.slice(0, 8).map((x) => <div key={x}><time>{clock(x)}</time><span>{t.cleanDone}</span></div>)}
      </div>
    </>
  );
}

function HamsterDetail({ m, t }: { m: HouseModel; t: Strings }) {
  const h = m.hamster;
  return (
    <>
      <h3><Dot h={h.health} />{t.hamster}</h3>
      <p className={s.sub}>{h.th ? h.th.device : t.thNoData}</p>
      {h.th && (
        <div className={s.kpis}>
          <div className={cx(s.kpi, outTemp(h.th.temp) && s.kpiWarn)}><b>{fmt(h.th.temp, 1, '℃')}</b><small>{t.tempOk(TEMP_OK[0], TEMP_OK[1])}</small></div>
          <div className={cx(s.kpi, (h.th.hum ?? 0) > HUM_MAX && s.kpiWarn)}><b>{fmt(h.th.hum, 0, '%')}</b><small>{t.humBattery(h.th.battery ?? '—')}</small></div>
        </div>
      )}
      <div className={s.label}>{t.wheel}{!h.connected && <span className={s.later}>{t.planned}</span>}</div>
      <div className={s.kpis}>
        <div className={s.kpi}><b>{h.connected ? fmt(h.rpm, 0) : '—'}</b><small>{t.rpmNow}</small></div>
        <div className={s.kpi}><b>{h.connected ? fmt(h.today, 0) : '—'}</b><small>{t.turnsToday}</small></div>
      </div>
      <p className={s.note}>{t.wheelNote}</p>
    </>
  );
}
