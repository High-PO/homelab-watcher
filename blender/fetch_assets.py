"""
Poly Haven(https://polyhaven.com, 모두 CC0) 에서 실사 에셋을 내려받는다.

    python -I blender/fetch_assets.py

blender/assets/<id>/ 에 받는다(.gitignore 됨). 모델은 glTF 1k, 재질은 1k 색·법선(GL)·거칠기 jpg.
build.py 가 여기서 불러와 집에 배치하고 라이트맵을 굽는다.
"""

import json
import os
import sys
import urllib.request

MODELS = [
    'sofa_02',                  # 거실 체스터필드 가죽 소파
    'modern_coffee_table_01',   # 거실 테이블
    'modern_wooden_cabinet',    # TV 장
    'side_table_01',            # 소파 옆 / 침대 옆
    'potted_plant_01',          # 큰 나무 화분
    'potted_plant_02',          # 몬스테라 계열
    'potted_plant_04',          # 흰 화분 알로에
    'throw_pillows_01',         # 소파 쿠션
    'steel_frame_shelves_01',   # 햄스터 방 선반
    'book_encyclopedia_set_01', # 선반 위 책
]
TEXTURES = [
    'laminate_floor_02',        # 마루
    'painted_plaster_wall',     # 벽
    'rough_linen',              # 이불·러그
]

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'assets')
UA = {'User-Agent': 'homelab-watcher-asset-fetch/1.0'}


def get_json(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        return json.load(r)


def download(url, path):
    if os.path.exists(path):
        return 0
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r, open(path + '.part', 'wb') as f:
        n = 0
        while True:
            b = r.read(1 << 16)
            if not b:
                break
            f.write(b)
            n += len(b)
    os.replace(path + '.part', path)
    return n


def main():
    total = 0
    for aid in MODELS:
        g = get_json(f'https://api.polyhaven.com/files/{aid}')['gltf']['1k']['gltf']
        d = os.path.join(ROOT, aid)
        total += download(g['url'], os.path.join(d, os.path.basename(g['url'])))
        for rel, inc in g.get('include', {}).items():
            total += download(inc['url'], os.path.join(d, rel))
        print(f'model {aid}')
    for aid in TEXTURES:
        f = get_json(f'https://api.polyhaven.com/files/{aid}')
        d = os.path.join(ROOT, aid)
        for key, name in (('Diffuse', 'diff'), ('nor_gl', 'nor'), ('Rough', 'rough')):
            jpg = f[key]['1k']['jpg']
            total += download(jpg['url'], os.path.join(d, f'{name}.jpg'))
        print(f'texture {aid}')
    print(f'downloaded {total / 1e6:.1f} MB')


if __name__ == '__main__':
    sys.exit(main())
