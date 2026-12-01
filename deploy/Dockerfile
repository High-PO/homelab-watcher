# 플러그인(dist/)을 담는 작은 이미지. Grafana Pod 의 initContainer 가 /plugin 을
# /var/lib/grafana/plugins/highpo-homelabwatcher-panel 로 복사한다 (README 의 "배포" 참고).
# 3D 모델이 수 MB 라 ConfigMap(1MB 제한)으로는 못 싣는다.
#
#   npm run build
#   docker build -f deploy/Dockerfile -t <registry>/highpo-homelabwatcher-panel:<version> dist
#
# 빌드 컨텍스트가 dist/ 다 (node_modules 를 보내지 않게).
FROM busybox:1.36.1
COPY . /plugin/
