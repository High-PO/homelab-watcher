"""blender/assets 의 glTF 들을 하나씩 불러와 크기(three 좌표 x·y·z, 미터)와 메시·재질 수를 찍는다."""
import glob
import os

import bpy  # noqa: I001
from mathutils import Vector

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'assets')
for path in sorted(glob.glob(os.path.join(ROOT, '*', '*.gltf'))):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=path)
    meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    lo = Vector((1e9, 1e9, 1e9))
    hi = -lo
    tris = 0
    for o in meshes:
        for c in o.bound_box:
            w = o.matrix_world @ Vector(c)
            lo = Vector(map(min, lo, w))
            hi = Vector(map(max, hi, w))
        tris += sum(len(p.vertices) - 2 for p in o.data.polygons)
    mats = {m.name for o in meshes for m in o.data.materials if m}
    size = hi - lo
    # Blender (x, y, z-up) → three (x, y-up, z)
    print(f'{os.path.basename(os.path.dirname(path)):28s} size x={size.x:.2f} y={size.z:.2f} z={size.y:.2f}  '
          f'min_y={lo.z:.2f}  meshes={len(meshes)} tris={tris} mats={sorted(mats)}  objs={[o.name for o in meshes][:6]}')
