#!/bin/sh
# blender/out/*.glb → src/static/models/*.glb
# meshopt 로 형상을 압축하고(패널이 MeshoptDecoder 로 푼다) 텍스처를 WebP 로 바꾼다.
# --prune-attributes false: 텍스처 없는 표시창(litter_screen)의 UV 를 지우지 않게
# --palette false: 색을 팔레트 텍스처 + TEXCOORD_1 로 바꾸는데 three 0.149 는 map 에 TEXCOORD_1 을 못 쓴다
#   docker run --rm -v "$PWD:/work" -w /work node:20.18.1-bookworm sh blender/optimize.sh
set -e
mkdir -p src/static/models
for f in blender/out/*.glb; do
  name=$(basename "$f")
  npx -y @gltf-transform/cli@4.1.1 optimize "$f" "src/static/models/$name" \
    --compress meshopt --texture-compress webp --texture-size 2048 --prune-attributes false --palette false --simplify false --flatten false --join false --instance false >/dev/null
  echo "$name: $(du -k "src/static/models/$name" | cut -f1) KB"
done
