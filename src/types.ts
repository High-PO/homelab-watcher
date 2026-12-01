export interface HouseOptions {
  /** 패널 위 제목. 비우면 언어별 기본 이름 */
  title: string;
  /** 'auto' | 'ko' | 'en' | 'ja' */
  language: string;
}

export type Health = 'ok' | 'warn' | 'bad' | 'idle';

export interface NodeInfo {
  name: string;
  ready: boolean;
  cpu?: number;
  mem?: number;
  pods?: number;
  /** 사람이 읽는 문제 설명 (CrashLoop, OOM 등) */
  problems: string[];
  health: Health;
}

export interface LitterInfo {
  device: string;
  online: boolean;
  full: boolean;
  /** fault 값이 마지막으로 바뀐 시각 (Full 이면 Full 이 된 시각), epoch 초 */
  faultChangedAt?: number;
  /** 고장 코드 (0 = 정상) */
  fault: number;
  cleans24h?: number;
  lastCleanAt?: number;
  /** 동작 상태: 0 대기 / 1·2 고양이 감지 / 3 청소 중 */
  state?: number;
  sandKg?: number;
  /** 최근 24시간 청소 완료 시각들, epoch 초 (최신 먼저) */
  cleanHistory: number[];
  health: Health;
}

export interface ThInfo {
  device: string;
  temp?: number;
  hum?: number;
  battery?: string;
}

export interface HamsterInfo {
  /** 쳇바퀴 센서 연결 여부 */
  connected: boolean;
  rpm?: number;
  today?: number;
  /** 케이지 안 온습도 센서 */
  th?: ThInfo;
  health: Health;
}

export interface HouseModel {
  nodes: NodeInfo[];
  litter?: LitterInfo;
  hamster: HamsterInfo;
}

export type RoomKey = 'server' | 'litter' | 'hamster';
