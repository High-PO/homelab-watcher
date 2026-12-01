# homelab-watcher

Grafana 대시보드를 **3D로 지은 우리 집**으로 만드는 패널 플러그인입니다.
홈랩 서버 랙, 고양이 자동 화장실, 햄스터 케이지가 방마다 놓여 있고, 기기를 누르면 카메라가 그 방 안으로 들어갑니다.
화면의 모든 상태는 Prometheus 호환 데이터소스(Prometheus · Grafana Mimir)의 실제 지표로 움직입니다.

- 만든 과정: **[【Grafana 개조해보기】 홈 대시보드 만들어보기](https://blog.itmango.net/66)**
- 영감: Grafana 커뮤니티의 *Furwall* (네트워크 인터페이스 11,000개를 고양이 털로 그린 대시보드)

> 이 레포는 공개용으로 정리한 보관본(아카이브)입니다. 기기별 지표 이름은 예시로 바꿔 두었습니다.

---

## 무엇을 보여주나

| 장면 | 보여주는 것 |
|---|---|
| 집 전체 (밤) | 방마다 놓인 기기, 상단 상태 칩. 마우스를 올리면 요약, 누르면 방 안으로 |
| 서버실 복도 | 노드마다 랙 하나. LED 색 = 노드 상태(주황 주의, 빨강 NotReady), 실행 중 파드 수, CPU·메모리 |
| 고양이 화장실 | 쓰레기통 가득 참, 청소 횟수·시각, 모래 무게, 표시창(OK / FULL / CLEAN / ERR), 청소 중이면 드럼 회전 |
| 햄스터 케이지 | 온습도(적정 18~28℃, 습도 70% 이하), 쳇바퀴 rpm (센서 연결 전에는 천천히 도는 연출) |

한국어 · English · 日本語를 지원합니다 (패널 옵션 또는 Grafana 사용자 언어).

## 기술 스택

| 영역 | 사용한 것 |
|---|---|
| 패널 | Grafana 패널 플러그인 (React + TypeScript, `@grafana/create-plugin`), Grafana 10.4+ |
| 3D | three.js r149 — GLTFLoader, MeshoptDecoder, EffectComposer, UnrealBloomPass, Reflector |
| 모델링 | Blender 4.2 (PyPI `bpy`, Docker 안에서 화면 없이 실행), Cycles 라이트맵 굽기, OIDN 잡음 제거 |
| 에셋 | [Poly Haven](https://polyhaven.com) CC0 스캔 모델 · PBR 재질 |
| 압축 | gltf-transform (meshopt 형상, WebP 텍스처) |
| 배포 | 플러그인 이미지 + Grafana initContainer (GitOps) |

## 구조

```
src/
  module.ts             패널 옵션 (제목, 언어)
  data.ts               쿼리 결과(refId 별) → 화면 모델
  components/HousePanel.tsx   React 오버레이 (칩, 툴팁, 상세 패널)
  scene/HouseScene.ts   three.js 장면 4개, 카메라 이동, 라이트맵 재질, 후처리
  i18n.ts               ko / en / ja 사전
  static/models/        props.glb · house.glb · rooms.glb (blender/ 가 만든다)
blender/
  build.py              모델 만들기 + 라이트맵 굽기
  fetch_assets.py       Poly Haven 에셋 받기 (blender/assets/, git 제외)
  optimize.sh           gltf-transform 압축
deploy/Dockerfile       플러그인 이미지
dashboards/house.json   예시 대시보드
```

### 빛: Unity처럼 굽는다

정적인 방(바닥·벽·가구)은 Blender Cycles로 직접광 + 간접광 + 소품 그림자를 **두 번째 UV의 라이트맵**에 굽습니다.
패널은 `MeshStandardMaterial`을 `onBeforeCompile`로 고쳐 **색 텍스처 × 라이트맵**을 발광으로 그리고(확산색은 검게 두어 실시간 조명이 두 번 비추지 않게),
반사·법선·거칠기만 실시간으로 더합니다. 잎사귀처럼 잘게 쪼개진 에셋(`rt_*`)과 움직이는 소품만 실시간 조명을 받습니다.

후처리: HalfFloat + MSAA 렌더 타깃 → UnrealBloom → ACES 톤매핑 · sRGB · 비네팅 · 필름 그레인.

## 데이터 연결

패널은 **refId** 로 쿼리를 구분합니다. 서버 쪽은 kube-state-metrics · node-exporter 표준 지표 그대로이고,
화장실 · 온습도 · 쳇바퀴는 `dashboards/house.json` 에 **예시 지표 이름**으로 들어 있으니 각자 exporter 에 맞게 바꿔 쓰세요.

| refId | 기대하는 값 | 라벨 |
|---|---|---|
| `node_ready` | 노드 Ready면 1 | `node` |
| `node_cpu`, `node_mem` | 사용률 % | `nodename` |
| `node_pods` | 파드 수 | `node` |
| `pod_problems`, `pod_oom` | 문제 파드 (값은 무시) | `node`, `namespace`, `pod`/`container`, `reason` |
| `litter_full` | 쓰레기통 가득 참이면 1 | `device` |
| `litter_fault` | 고장 코드 (0 = 정상) | `device` |
| `litter_fault_changed` | 고장 코드가 바뀐 시각 (epoch 초) | `device` |
| `litter_state` | 0 대기 · 1·2 고양이 감지 · 3 청소 중 | `device` |
| `litter_cleans_24h` | 24시간 청소 횟수 | `device` |
| `litter_last_clean` | 마지막 청소 시각 (epoch 초) | `device` |
| `litter_clean_history` | 청소 시각 (range 쿼리) | `device` |
| `litter_sand` | 모래 무게 kg | `device` |
| `litter_online` | 온라인이면 1 | `device` |
| `th` | 온도 ℃ / 습도 % | `device`, `code` = `temperature` \| `humidity` |
| `th_battery` | 배터리 상태 (값 1인 행의 `value` 라벨을 표시) | `device`, `value` |
| `hamster_rpm` | 쳇바퀴 rpm | — |
| `hamster_today` | 오늘 회전 수 | — |

## 빌드

```bash
npm ci
npm run build          # dist/
```

3D 모델 다시 만들기 (선택):

```bash
python -I blender/fetch_assets.py                     # Poly Haven 에셋 받기
docker build -t house-blender:4.2 blender
docker run --rm -v "$PWD:/work" house-blender:4.2 blender/build.py
docker run --rm -v "$PWD:/work" -w /work node:20 sh blender/optimize.sh
```

## 배포

플러그인은 서명이 없으니 Grafana 설정에서 허용합니다.

```ini
[plugins]
allow_loading_unsigned_plugins = highpo-homelabwatcher-panel
```

모델이 약 9MB라 ConfigMap(1MB 제한)에는 들어가지 않습니다. 플러그인을 이미지로 만들고 initContainer가 복사하게 합니다
(kube-prometheus-stack의 grafana 값 예시):

```yaml
grafana:
  extraInitContainers:
    - name: homelab-watcher-plugin
      image: <registry>/highpo-homelabwatcher-panel:<version>
      command: ["sh", "-c", "cp -r /plugin/. /target/"]
      volumeMounts: [{ name: homelab-watcher-plugin, mountPath: /target }]
  extraContainerVolumes:
    - name: homelab-watcher-plugin
      emptyDir: { sizeLimit: 64Mi }
  extraVolumeMounts:
    - name: homelab-watcher-plugin
      mountPath: /var/lib/grafana/plugins/highpo-homelabwatcher-panel
      readOnly: true
```

## 라이선스

- 코드: Apache License 2.0 (`LICENSE`)
- 3D 에셋: Poly Haven, [CC0](https://polyhaven.com/license)
