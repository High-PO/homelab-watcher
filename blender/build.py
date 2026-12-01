"""
"우리 집 관제실" 3D 모델을 헤드리스 Blender(bpy)로 만든다.

    docker build -t house-blender:4.2 blender
    docker run --rm -v "$PWD:/work" house-blender:4.2 blender/build.py            # glb 만
    docker run --rm -v "$PWD:/work" house-blender:4.2 blender/build.py --preview  # + Cycles 미리보기 PNG

출력 (src/static/models/)
  props.glb  움직이는 소품. 패널 코드가 이름으로 찾아 복제하고 데이터에 맞춰 움직인다.
             rack, litter(litter_drum, litter_screen), cage(cage_wheel, cage_hamster), cat(cat_body)
  house.glb  집 도면의 고정된 부분(바닥, 벽, 가구). 색과 그림자(AO)를 한 장의 텍스처로 구웠다.
  rooms.glb  줌인 장면의 방 3개: room_bath, room_den, room_hall. 방마다 텍스처를 구웠다.

좌표: 함수 인자는 three.js 기준(x 오른쪽, y 위, z 앞)으로 받고 Blender(z 위)로 바꾼다.
glTF 내보내기가 다시 y-up 으로 돌려 주므로 패널 코드의 좌표와 그대로 맞는다.
"""

import math
import os
import random
import sys

import bpy  # noqa: I001  (bpy 를 먼저 불러와야 addon_utils 가 생긴다)
import addon_utils
import bmesh
import numpy as np
from mathutils import Vector

# 원본 glb. optimize.sh 가 gltf-transform 으로 압축해서 src/static/models/ 에 넣는다
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'out')
PREVIEW = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'preview')
BAKE_SAMPLES = 160
random.seed(7)


# ---------------------------------------------------------------------------
# 기본 헬퍼
# ---------------------------------------------------------------------------

def P(x, y, z):
    """three.js 좌표 → Blender 좌표"""
    return Vector((x, -z, y))


def hexc(h, a=1.0):
    """sRGB hex → 선형 RGBA (Principled 의 Base Color 는 선형값)"""
    def lin(c):
        c /= 255
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    return (lin((h >> 16) & 255), lin((h >> 8) & 255), lin(h & 255), a)


_mats = {}


def mat(name, color, rough=0.6, metal=0.0, **kw):
    """Principled 재질. kw: clearcoat, transmission, alpha, emission(hex), emission_strength, ior"""
    if name in _mats:
        return _mats[name]
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = hexc(color)
    b.inputs['Roughness'].default_value = rough
    b.inputs['Metallic'].default_value = metal
    if 'clearcoat' in kw:
        b.inputs['Coat Weight'].default_value = kw['clearcoat']
        b.inputs['Coat Roughness'].default_value = kw.get('coat_rough', 0.15)
    if 'transmission' in kw:
        b.inputs['Transmission Weight'].default_value = kw['transmission']
        b.inputs['IOR'].default_value = kw.get('ior', 1.45)
    if 'alpha' in kw:
        b.inputs['Alpha'].default_value = kw['alpha']
        m.blend_method = 'BLEND'
    if 'emission' in kw:
        b.inputs['Emission Color'].default_value = hexc(kw['emission'])
        b.inputs['Emission Strength'].default_value = kw.get('emission_strength', 1.0)
    if kw.get('vcol'):
        # 정점 색을 그대로 Base Color 로 쓴다 (glTF COLOR_0). 곱하기 노드는 glTF 로 못 나가서
        # 색 자체를 vertex_noise() 가 정점에 칠한다. 정점 색이 없는 메시는 이 재질을 쓰면 안 된다.
        a = m.node_tree.nodes.new('ShaderNodeVertexColor')
        a.layer_name = 'Col'
        m.node_tree.links.new(a.outputs['Color'], b.inputs['Base Color'])
        m['tint'] = color
    _mats[name] = m
    return m


def adopt(o, parent):
    """월드 위치를 유지한 채 부모에 붙인다. 모든 좌표는 월드(three) 기준으로 적는다."""
    bpy.context.view_layer.update()
    o.parent = parent
    o.matrix_parent_inverse = parent.matrix_world.inverted()


def link(o, parent=None):
    if o.name not in bpy.context.scene.collection.objects:
        bpy.context.scene.collection.objects.link(o)
    if parent is not None:
        adopt(o, parent)
    return o


def _finish(o, m, parent, name):
    if name:
        o.name = name
    if m is not None:
        o.data.materials.clear()
        o.data.materials.append(m)
    if parent is not None:
        adopt(o, parent)
    return o


def _apply_scale(o):
    bpy.ops.object.select_all(action='DESELECT')
    o.select_set(True)
    bpy.context.view_layer.objects.active = o
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)


def smooth(o, angle=40):
    bpy.ops.object.select_all(action='DESELECT')
    o.select_set(True)
    bpy.context.view_layer.objects.active = o
    bpy.ops.object.shade_smooth_by_angle(angle=math.radians(angle))
    return o


def bevel(o, width, seg=3, angle=40):
    md = o.modifiers.new('bevel', 'BEVEL')
    md.width = width
    md.segments = seg
    md.limit_method = 'ANGLE'
    md.angle_limit = math.radians(angle)
    md.harden_normals = False
    smooth(o, 35)
    return o


def box(w, h, d, at, m=None, parent=None, name=None, bev=0.0, rot=None):
    """three 좌표의 중심 at 에 w(x) × h(y) × d(z) 상자"""
    bpy.ops.mesh.primitive_cube_add(size=1, location=P(*at))
    o = bpy.context.object
    o.scale = (w, d, h)
    if rot:
        o.rotation_euler = rot
    _apply_scale(o)
    if bev:
        bevel(o, bev)
    return _finish(o, m, parent, name)


def cyl(r, h, at, m=None, parent=None, name=None, seg=48, bev=0.0, axis='y', r2=None, cap=True):
    """세로(y) 원기둥. axis='z' 면 앞뒤 방향, 'x' 면 좌우 방향. r2 는 위쪽 반지름(원뿔대)"""
    if r2 is None:
        bpy.ops.mesh.primitive_cylinder_add(vertices=seg, radius=r, depth=h, location=P(*at),
                                            end_fill_type='NGON' if cap else 'NOTHING')
    else:
        bpy.ops.mesh.primitive_cone_add(vertices=seg, radius1=r, radius2=r2, depth=h, location=P(*at),
                                        end_fill_type='NGON' if cap else 'NOTHING')
    o = bpy.context.object
    if axis == 'z':
        o.rotation_euler = (math.pi / 2, 0, 0)
    elif axis == 'x':
        o.rotation_euler = (0, math.pi / 2, 0)
    if bev:
        bevel(o, bev)
    else:
        smooth(o)
    return _finish(o, m, parent, name)


def sphere(r, at, m=None, parent=None, name=None, scale=(1, 1, 1), seg=32, sub=0):
    if sub:
        seg = min(seg, 14)  # 세분화가 다시 매끈하게 만든다
    bpy.ops.mesh.primitive_uv_sphere_add(segments=seg, ring_count=seg // 2, radius=r, location=P(*at))
    o = bpy.context.object
    sx, sy, sz = scale
    o.scale = (sx, sz, sy)
    _apply_scale(o)
    bpy.ops.object.shade_smooth()
    if sub:
        md = o.modifiers.new('sub', 'SUBSURF')
        md.levels = sub
        md.render_levels = sub
    return _finish(o, m, parent, name)


def torus(R, r, at, m=None, parent=None, name=None, axis='z', seg=(64, 16)):
    bpy.ops.mesh.primitive_torus_add(major_radius=R, minor_radius=r, major_segments=seg[0], minor_segments=seg[1],
                                     location=P(*at))
    o = bpy.context.object
    if axis == 'z':      # 고리가 화면을 향한다 (three 의 xy 평면)
        o.rotation_euler = (math.pi / 2, 0, 0)
    elif axis == 'x':
        o.rotation_euler = (0, math.pi / 2, 0)
    bpy.ops.object.shade_smooth()
    return _finish(o, m, parent, name)


def empty(name, at, parent=None):
    o = bpy.data.objects.new(name, None)
    o.location = P(*at)
    link(o, parent)
    return o


def boolean(target, cutter, op='DIFFERENCE'):
    md = target.modifiers.new('bool', 'BOOLEAN')
    md.operation = op
    md.object = cutter
    md.solver = 'EXACT'
    bpy.ops.object.select_all(action='DESELECT')
    target.select_set(True)
    bpy.context.view_layer.objects.active = target
    # 비트를 뒤에 쌓인 bevel 보다 먼저 적용해야 잘린 모서리도 둥글어진다
    bpy.ops.object.modifier_move_to_index(modifier='bool', index=0)
    bpy.ops.object.modifier_apply(modifier='bool')
    bpy.data.objects.remove(cutter, do_unlink=True)


def vertex_noise(o, base=1.0, amp=0.12, freq=6.0, seed=0, stripes=None):
    """정점 색에 잡음을 넣어 결/얼룩을 만든다. stripes=(축, 주기) 면 나뭇결처럼 줄무늬를 섞는다."""
    me = o.data
    tint = hexc(o.active_material.get('tint', 0xffffff)) if o.active_material else (1, 1, 1, 1)
    if 'Col' not in me.color_attributes:
        me.color_attributes.new('Col', 'BYTE_COLOR', 'CORNER')
    col = me.color_attributes['Col']
    rnd = random.Random(seed)
    phase = [rnd.random() * 10 for _ in range(6)]
    for poly in me.polygons:
        for li in poly.loop_indices:
            v = me.vertices[me.loops[li].vertex_index].co
            n = (math.sin(v.x * freq + phase[0]) * math.sin(v.y * freq * 1.3 + phase[1]) * math.sin(v.z * freq * 0.7 + phase[2]))
            n += 0.5 * math.sin(v.x * freq * 3.1 + phase[3]) * math.sin(v.y * freq * 2.7 + phase[4])
            if stripes:
                ax, per = stripes
                n += 0.8 * math.sin(v[ax] * math.tau / per + 2 * math.sin(v[(ax + 1) % 3] * 3))
            k = max(0.0, min(1.2, base + amp * n * 0.5))
            col.data[li].color = (min(1, tint[0] * k), min(1, tint[1] * k), min(1, tint[2] * k), 1)


def ensure_vcol(root):
    """정점 색 재질을 쓰는데 아직 색을 안 칠한 메시에 옅은 얼룩을 칠한다 (안 칠하면 검게 나온다)"""
    for o in collect(root):
        if o.type == 'MESH' and o.active_material and 'tint' in o.active_material and 'Col' not in o.data.color_attributes:
            vertex_noise(o, 0.97, 0.1, 25, seed=hash(o.name) % 97)


def collect(root):
    out = [root]
    for c in root.children_recursive:
        out.append(c)
    return out


# ---------------------------------------------------------------------------
# 소품 (props.glb)
# ---------------------------------------------------------------------------

def make_rack():
    """19인치 랙. 크기 0.95 × 2.1 × 0.9, 앞면 z=+0.45. LED 는 패널 코드가 z=0.475 에 따로 그린다."""
    root = empty('rack', (0, 0, 0))
    steel = mat('rack_steel', 0x1b1f27, 0.38, 0.85)
    dark = mat('rack_inner', 0x0a0c10, 0.6, 0.4)
    face = mat('server_face', 0x2a2f38, 0.32, 0.9)
    face2 = mat('server_face_alt', 0x3a3f4a, 0.28, 0.9)
    glass = mat('rack_glass', 0x9aa8b8, 0.05, 0.0, alpha=0.18)
    # 몸통: 옆판 2, 위/아래판, 뒤판
    box(0.05, 2.1, 0.9, (-0.45, 1.05, 0), steel, root, bev=0.012)
    box(0.05, 2.1, 0.9, (0.45, 1.05, 0), steel, root, bev=0.012)
    box(0.95, 0.06, 0.9, (0, 2.07, 0), steel, root, bev=0.012)
    box(0.95, 0.1, 0.9, (0, 0.05, 0), steel, root, bev=0.012)
    box(0.85, 1.95, 0.02, (0, 1.05, -0.43), dark, root)
    # 서버 16U (높이 0.115) — LED 행과 같은 간격
    for r in range(16):
        y = 0.2 + r * 0.115
        box(0.84, 0.105, 0.8, (0, y, 0.0), dark, root)
        box(0.84, 0.1, 0.02, (0, y, 0.44), face2 if r % 5 == 0 else face, root, bev=0.004)
        box(0.3, 0.05, 0.005, (0.18, y, 0.452), dark, root)  # 디스크 베이 홈
    # 앞문: 틀 + 유리
    for x in (-0.44, 0.44):
        box(0.03, 2.0, 0.03, (x, 1.05, 0.465), steel, root, bev=0.006)
    for y in (0.07, 2.04):
        box(0.9, 0.03, 0.03, (0, y, 0.465), steel, root, bev=0.006)
    box(0.86, 1.96, 0.008, (0, 1.05, 0.462), glass, root, name='rack_glass')
    # 손잡이
    box(0.02, 0.35, 0.03, (0.4, 1.1, 0.49), mat('chrome', 0xd8dde3, 0.15, 1.0), root, bev=0.008)
    # 바퀴
    for x in (-0.38, 0.38):
        for z in (-0.35, 0.35):
            cyl(0.035, 0.04, (x, 0.035, z), mat('caster', 0x111111, 0.7), root, axis='x', seg=16)
    return root


def make_litter():
    """원형 자동 화장실. 받침(반지름 ~1.05) 위에 드럼(중심 y=1.0, 반지름 1.0)이 앞을 향해 열려 있다.
    litter_drum 은 z 축(앞뒤)으로 돌고, litter_screen 은 패널 코드가 글자를 그리는 판이다."""
    root = empty('litter', (0, 0, 0))
    white = mat('litter_white', 0xf4f5f7, 0.3, 0.0, clearcoat=0.7, coat_rough=0.12)
    grey = mat('litter_grey', 0xb8bec7, 0.35, 0.1)
    dark = mat('litter_dark', 0x1f2329, 0.85)
    sand = mat('litter_sand', 0xd8cfbd, 0.95, vcol=True)

    # 받침: 아래가 살짝 넓은 원기둥 + 윗면 테
    base = cyl(1.05, 0.44, (0, 0.22, 0), white, root, seg=96, bev=0.04, r2=0.99, name='litter_base')
    torus(0.995, 0.035, (0, 0.445, 0), grey, root, axis='y', seg=(96, 12))
    # 앞쪽 조작부 (화면이 붙는 둥근 사각 판)
    box(0.46, 0.2, 0.06, (0, 0.21, 1.0), dark, root, bev=0.03, name='litter_panel')
    bpy.ops.mesh.primitive_plane_add(size=1, location=P(0, 0.21, 1.034))
    scr = bpy.context.object
    scr.rotation_euler = (math.pi / 2, 0, 0)
    scr.scale = (0.36, 0.14, 1)
    _apply_scale(scr)
    _finish(scr, mat('litter_screen', 0x0b0e12, 0.2, emission=0x0b0e12), root, 'litter_screen')
    # 바닥 고무발
    for a in range(4):
        t = a * math.pi / 2 + math.pi / 4
        cyl(0.07, 0.02, (math.cos(t) * 0.85, 0.01, math.sin(t) * 0.85), dark, root, seg=16)

    # 드럼: 아래가 잘린 구 껍질 + 앞쪽 큰 입구
    drum = empty('litter_drum', (0, 1.0, 0), root)
    bpy.ops.mesh.primitive_uv_sphere_add(segments=64, ring_count=32, radius=1.0, location=P(0, 1.0, 0))
    shell = bpy.context.object
    bm = bmesh.new()
    bm.from_mesh(shell.data)
    # 아래쪽(받침 속) 잘라내기
    bmesh.ops.bisect_plane(bm, geom=bm.verts[:] + bm.edges[:] + bm.faces[:], plane_co=(0, 0, -0.62), plane_no=(0, 0, -1),
                           clear_outer=True)
    bm.to_mesh(shell.data)
    bm.free()
    cutter = cyl(0.52, 1.4, (0, 1.06, 0.8), None, None, axis='z', seg=64)
    boolean(shell, cutter)
    sol = shell.modifiers.new('thick', 'SOLIDIFY')
    sol.thickness = 0.045
    sol.offset = -1
    sol.material_offset = 1          # 안쪽 면은 두 번째 재질(회색)
    shell.data.materials.append(white)
    shell.data.materials.append(mat('litter_inside', 0x8e959e, 0.6))
    bpy.ops.object.shade_smooth()
    bevel(shell, 0.012, seg=1, angle=50)
    _finish(shell, None, drum, 'litter_shell')
    # 안쪽 어두운 면 (입구로 보이는 속)
    # 모래: 입구 아래 둥글게 쌓인 더미
    bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24, radius=0.78, location=(0, 0, 0))
    pile = bpy.context.object
    pile.scale = (1.0, 1.0, 0.36)
    _apply_scale(pile)
    pile.location = P(0, 0.52, 0.0)
    md = pile.modifiers.new('noise', 'DISPLACE')
    tex = bpy.data.textures.new('sand_noise', 'CLOUDS')
    tex.noise_scale = 0.08
    md.texture = tex
    md.strength = 0.03
    bpy.ops.object.shade_smooth()
    _finish(pile, sand, drum, 'litter_sand')
    vertex_noise(pile, 0.92, 0.25, 30, seed=3)
    # 입구 테두리 (회색 고무 링)
    torus(0.53, 0.035, (0, 1.06, 0.975), grey, drum, 'litter_lip', axis='z', seg=(96, 12))
    # 위쪽 손잡이 홈
    box(0.5, 0.05, 0.16, (0, 1.995, -0.1), grey, drum, bev=0.02)
    return root


def make_cage():
    """햄스터 리빙박스. 바닥 3.2 × 1.5, 높이 1.25. cage_wheel 은 z 축으로 돌고, cage_hamster 는 바퀴 아래에 있다."""
    root = empty('cage', (0, 0, 0))
    L, H, D = 3.2, 1.25, 1.5
    glass = mat('cage_glass', 0xeaf2fa, 0.04, 0.0, alpha=0.14)
    frame = mat('cage_frame', 0xf2f4f6, 0.35, 0.0, clearcoat=0.4)
    mesh_m = mat('cage_mesh', 0xc9d0d8, 0.4, 0.6)
    bed = mat('bedding', 0xe2c99d, 1.0, vcol=True)
    wood = mat('cage_wood', 0xc4955c, 0.75, vcol=True)
    plastic = mat('cage_plastic', 0x9ad0c2, 0.35, clearcoat=0.5)
    # 유리 벽 4장 (두께가 있어야 모서리가 반짝인다)
    t = 0.025
    box(L, H, t, (0, H / 2, D / 2), glass, root, 'cage_glass_front')
    box(L, H, t, (0, H / 2, -D / 2), glass, root, 'cage_glass_back')
    box(t, H, D, (-L / 2, H / 2, 0), glass, root, 'cage_glass_l')
    box(t, H, D, (L / 2, H / 2, 0), glass, root, 'cage_glass_r')
    # 흰 바닥 트레이와 위 테두리, 철망 뚜껑
    box(L + 0.06, 0.12, D + 0.06, (0, 0.06, 0), frame, root, bev=0.03)
    for z in (D / 2, -D / 2):
        box(L + 0.06, 0.06, 0.05, (0, H, z), frame, root, bev=0.015)
    for x in (L / 2, -L / 2):
        box(0.05, 0.06, D + 0.06, (x, H, 0), frame, root, bev=0.015)
    for i in range(1, 32):
        box(0.008, 0.008, D, (-L / 2 + i * L / 32, H + 0.02, 0), mesh_m, root)
    # 베딩: 잘게 나눈 판을 잡음으로 울퉁불퉁하게
    bpy.ops.mesh.primitive_grid_add(x_subdivisions=80, y_subdivisions=40, size=1, location=P(0, 0.3, 0))
    g = bpy.context.object
    g.scale = (L - 0.05, D - 0.05, 1)
    _apply_scale(g)
    md = g.modifiers.new('noise', 'DISPLACE')
    tex = bpy.data.textures.new('bed_noise', 'VORONOI')
    tex.noise_scale = 0.06
    md.texture = tex
    md.strength = 0.05
    bpy.ops.object.shade_smooth()
    _finish(g, bed, root, 'cage_bedding')
    vertex_noise(g, 0.85, 0.5, 45, seed=11)
    vertex_noise(box(L - 0.05, 0.2, D - 0.05, (0, 0.18, 0), bed, root), 0.8, 0.3, 30, seed=12)  # 베딩 속
    # 나무 집 (아치형 문)
    hut = box(0.6, 0.38, 0.48, (1.05, 0.5, -0.25), wood, root, 'cage_hut', bev=0.02)
    door = cyl(0.11, 0.6, (1.05, 0.44, 0.0), None, None, axis='z', seg=32)
    boolean(hut, door)
    vertex_noise(hut, 0.9, 0.35, 8, seed=5, stripes=(0, 0.05))
    bpy.ops.mesh.primitive_cone_add(vertices=4, radius1=0.5, radius2=0.0, depth=0.3, location=P(1.05, 0.84, -0.25))
    roof = bpy.context.object
    roof.rotation_euler = (0, 0, math.pi / 4)
    bevel(roof, 0.015)
    _finish(roof, wood, root, 'cage_roof')
    vertex_noise(roof, 0.85, 0.35, 8, seed=6, stripes=(2, 0.06))
    # 계단 타워, 경사로
    tower = box(0.45, 0.55, 0.45, (-1.25, 0.6, -0.3), wood, root, bev=0.02)
    vertex_noise(tower, 0.9, 0.35, 8, seed=8, stripes=(1, 0.05))
    ramp = box(0.9, 0.04, 0.35, (-0.2, 0.48, 0.25), wood, root, bev=0.01, rot=(0, -0.35, 0))
    vertex_noise(ramp, 0.9, 0.3, 8, seed=9, stripes=(0, 0.04))
    # 물병, 밥그릇
    cyl(0.07, 0.5, (-1.48, 0.85, 0.5), mat('bottle', 0xdde9f5, 0.05, alpha=0.35), root, seg=24)
    cyl(0.16, 0.06, (-0.75, 0.33, 0.35), mat('bowl', 0xe9e2d6, 0.4, clearcoat=0.3), root, seg=32, bev=0.015)
    # 쳇바퀴 (지름 0.72) — 받침대 + 회전부
    box(0.05, 0.45, 0.05, (0.2, 0.55, -0.5), plastic, root, bev=0.01)
    box(0.4, 0.04, 0.2, (0.2, 0.32, -0.5), plastic, root, bev=0.01)
    wx, wy, wz = 0.2, 0.75, -0.35
    wheel = empty('cage_wheel', (wx, wy, wz), root)
    rim_m = mat('wheel_rim', 0x7fc4b4, 0.3, clearcoat=0.6)
    torus(0.36, 0.022, (wx, wy, wz + 0.1), rim_m, wheel, axis='z', seg=(64, 10))
    torus(0.36, 0.022, (wx, wy, wz - 0.1), rim_m, wheel, axis='z', seg=(64, 10))
    cyl(0.36, 0.2, (wx, wy, wz), mat('wheel_tread', 0xe8f3f0, 0.3, alpha=0.45), wheel, axis='z', seg=64, cap=False)
    cyl(0.36, 0.012, (wx, wy, wz - 0.105), rim_m, wheel, axis='z', seg=64)
    for i in range(8):
        box(0.7, 0.015, 0.01, (wx, wy, wz - 0.095), rim_m, wheel, rot=(0, (i * math.pi) / 8, 0))
    cyl(0.04, 0.06, (wx, wy, wz - 0.12), plastic, wheel, axis='z', seg=24)
    # 햄스터
    hx, hy, hz = 0.2, 0.51, -0.35
    ham = empty('cage_hamster', (hx, hy, hz), root)

    def H(x, y, z):
        return (hx + x, hy + y, hz + z)
    fur = mat('ham_fur', 0xe9dccb, 0.95, vcol=True)
    body = sphere(0.11, H(0, 0, 0), fur, ham, 'ham_body', scale=(1.35, 0.95, 1), sub=1)
    vertex_noise(body, 0.95, 0.25, 40, seed=21)
    sphere(0.075, H(0.12, 0.02, 0), fur, ham, 'ham_head', scale=(1.1, 1, 1), sub=1)
    stripe = mat('ham_stripe', 0x6b5d50, 0.95)
    box(0.22, 0.012, 0.02, H(-0.01, 0.103, 0), stripe, ham, bev=0.005)
    pink = mat('ham_pink', 0xf0a8a8, 0.7)
    for z in (0.045, -0.045):
        sphere(0.025, H(0.11, 0.085, z), pink, ham, scale=(0.5, 1, 1))
        sphere(0.011, H(0.18, 0.045, z * 0.7), mat('ham_eye', 0x050505, 0.1), ham)
    sphere(0.012, H(0.195, 0.015, 0), pink, ham)
    for x in (0.08, -0.08):
        for z in (0.05, -0.05):
            sphere(0.022, H(x, -0.085, z), pink, ham, scale=(1, 0.6, 1))
    return root


def make_cat():
    """고양이. cat_body 가 숨 쉬듯 위아래로 커진다."""
    root = empty('cat', (0, 0, 0))
    fur = mat('cat_fur', 0xf3efe8, 0.95, vcol=True)
    orange = mat('cat_orange', 0xd98b3a, 0.95)
    black = mat('cat_black', 0x2a2724, 0.95)
    pink = mat('cat_pink', 0xe9a0a0, 0.7)
    body = sphere(0.42, (0, 0.3, 0), fur, root, 'cat_body', scale=(1.3, 0.68, 1.0), sub=1)
    vertex_noise(body, 0.97, 0.12, 25, seed=31)
    sphere(0.3, (-0.05, 0.42, -0.05), orange, body, 'cat_patch1', scale=(1.2, 0.5, 0.9), sub=1)
    sphere(0.22, (-0.35, 0.36, 0.12), black, body, 'cat_patch2', scale=(1.0, 0.55, 0.8), sub=1)
    head = sphere(0.25, (0.52, 0.38, 0.1), fur, root, 'cat_head', scale=(1.0, 0.92, 1.05), sub=1)
    sphere(0.17, (0.52, 0.5, 0.18), orange, root, scale=(1.0, 0.6, 0.8), sub=1)
    sphere(0.15, (0.46, 0.5, -0.02), black, root, scale=(1.0, 0.6, 0.8), sub=1)
    sphere(0.12, (0.7, 0.33, 0.1), fur, root, scale=(1, 0.75, 1.1), sub=1)  # 주둥이
    sphere(0.025, (0.81, 0.36, 0.1), pink, root)
    for z in (0.2, -0.0):
        bpy.ops.mesh.primitive_cone_add(vertices=12, radius1=0.08, radius2=0.01, depth=0.17, location=P(0.47, 0.62, z + 0.05))
        ear = bpy.context.object
        ear.rotation_euler = (0, 0, 0)
        bpy.ops.object.shade_smooth()
        _finish(ear, fur, root, None)
        sphere(0.022, (0.68, 0.43, z * 0.6 + 0.04), mat('cat_eye', 0x1a2a10, 0.05, clearcoat=1.0), root, scale=(0.6, 1.2, 1))
    for x in (0.3, -0.3):
        for z in (0.22, -0.18):
            sphere(0.075, (x, 0.05, z), fur, root, scale=(1.3, 0.6, 1), sub=1)
    # 꼬리: 곡선을 따라 굵기를 준 관
    bpy.ops.curve.primitive_bezier_curve_add(location=(0, 0, 0))
    cv = bpy.context.object
    sp = cv.data.splines[0]
    pts = [P(-0.5, 0.15, 0.0), P(-0.75, 0.1, 0.3), P(-0.45, 0.08, 0.5)]
    sp.bezier_points.add(1)
    for bp, p in zip(sp.bezier_points, pts):
        bp.co = p
        bp.handle_left_type = bp.handle_right_type = 'AUTO'
    cv.data.bevel_depth = 0.055
    cv.data.bevel_resolution = 4
    cv.data.use_fill_caps = True
    bpy.ops.object.convert(target='MESH')
    tail = bpy.context.object
    bpy.ops.object.shade_smooth()
    _finish(tail, orange, root, 'cat_tail')
    return root


# ---------------------------------------------------------------------------
# 고정된 방 (구워서 텍스처 한 장으로)
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# 실사 에셋 (Poly Haven CC0, blender/fetch_assets.py 로 받는다)
# ---------------------------------------------------------------------------

ASSETS = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'assets')


def asset_image(tex_id, kind, tint=None):
    """Poly Haven 재질 이미지. tint(hex) 를 주면 색을 곱한 사본을 만든다 (glTF 는 곱하기 노드를 못 싣는다)"""
    img = bpy.data.images.load(os.path.join(ASSETS, tex_id, f'{kind}.jpg'), check_existing=True)
    if kind != 'diff':
        img.colorspace_settings.name = 'Non-Color'
        return img
    if tint is None:
        return img
    w, h = img.size
    px = np.array(img.pixels[:]).reshape(h, w, 4)
    t = np.array([(tint >> 16) & 255, (tint >> 8) & 255, tint & 255]) / 255.0
    px[..., :3] *= t / max(1e-3, px[..., :3].reshape(-1, 3).mean(axis=0).mean() * 2.2)  # 원래 밝기와 비슷하게
    out = bpy.data.images.new(f'{tex_id}_{tint:06x}', w, h, alpha=False)
    out.pixels[:] = np.clip(px, 0, 1).ravel()
    out.file_format = 'JPEG'
    return out


def tex_mat(name, tex_id, tile_m, tint=None, normal=True):
    """반복 PBR 재질 (색·거칠기·법선). 이 재질을 쓰는 물체는 굽기 전에 box_uv 로 tile_m 미터 단위 UV 를 받는다"""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    b = nt.nodes['Principled BSDF']
    d = nt.nodes.new('ShaderNodeTexImage')
    d.image = asset_image(tex_id, 'diff', tint)
    nt.links.new(d.outputs['Color'], b.inputs['Base Color'])
    r = nt.nodes.new('ShaderNodeTexImage')
    r.image = asset_image(tex_id, 'rough')
    nt.links.new(r.outputs['Color'], b.inputs['Roughness'])
    if normal:
        n = nt.nodes.new('ShaderNodeTexImage')
        n.image = asset_image(tex_id, 'nor')
        nm = nt.nodes.new('ShaderNodeNormalMap')
        nt.links.new(n.outputs['Color'], nm.inputs['Color'])
        nt.links.new(nm.outputs['Normal'], b.inputs['Normal'])
    m['tile_m'] = tile_m
    return m


def box_uv(o, tile_m):
    """월드 좌표로 상자 투영 UV (면 방향마다 두 축). 반복 재질이 실제 크기로 깔린다"""
    me = o.data
    if not me.uv_layers:
        me.uv_layers.new(name='UVMap')
    uv = me.uv_layers[0].data
    mw = o.matrix_world
    nm = mw.to_3x3().inverted().transposed()
    for poly in me.polygons:
        n = (nm @ poly.normal).normalized()
        ax = max(range(3), key=lambda i: abs(n[i]))
        for li in poly.loop_indices:
            p = mw @ me.vertices[me.loops[li].vertex_index].co
            if ax == 2:      # 위·아래: x, y
                u, v = p.x, p.y
            elif ax == 1:    # 앞·뒤: x, z
                u, v = p.x, p.z
            else:            # 옆: y, z
                u, v = p.y, p.z
            uv[li].uv = (u / tile_m, v / tile_m)


ROOM = {'name': '', 'rt': []}   # 지금 짓는 방 이름과, 실시간 조명으로 보낼 에셋


def begin_room(name):
    ROOM['name'] = name
    ROOM['rt'] = []


def import_asset(aid, at, rot_y=0.0, scale=1.0, decimate=None, realtime=False):
    """glTF 에셋을 불러와 three 좌표 at 에 세운다(바닥이 at.y). 메시 목록을 돌려준다.
    decimate: 면이 많은 식물 등을 이 비율로 줄인다.
    realtime: 잎사귀처럼 잘게 쪼개진 에셋은 라이트맵 UV 를 망가뜨린다. 게임처럼 라이트맵에서 빼고
    실시간 조명을 받게 한다 → rt_<방>_<에셋> 한 덩어리로 합쳐 ROOM['rt'] 에 넣고 [] 를 돌려준다.
    굽기에서는 그림자만 드리운다."""
    import glob
    path = glob.glob(os.path.join(ASSETS, aid, '*.gltf'))[0]
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=path)
    new = [o for o in bpy.data.objects if o not in before]
    root = empty(f'asset_{aid}', at)
    root.rotation_euler = (0, 0, rot_y)
    root.scale = (scale, scale, scale)
    for o in new:
        if o.parent is None:
            o.parent = root
    meshes = [o for o in new if o.type == 'MESH']
    for o in meshes:
        if decimate and len(o.data.polygons) > 20000:
            md = o.modifiers.new('dec', 'DECIMATE')
            md.ratio = decimate
        # UV 는 첫 번째만 남기고 이름을 맞춘다 (합칠 때 같은 층으로 모이게)
        while len(o.data.uv_layers) > 1:
            o.data.uv_layers.remove(o.data.uv_layers[-1])
        if o.data.uv_layers:
            o.data.uv_layers[0].name = 'UVMap'
    if not realtime:
        return meshes
    bpy.context.view_layer.update()
    bpy.ops.object.select_all(action='DESELECT')
    for o in meshes:
        o.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    bpy.ops.object.convert(target='MESH')
    bpy.ops.object.join()
    o = bpy.context.object
    bpy.ops.object.parent_clear(type='CLEAR_KEEP_TRANSFORM')
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    o.name = f"rt_{ROOM['name']}_{aid}_{len(ROOM['rt'])}"
    ROOM['rt'].append(o)
    return []


def tile_mat(name, color, grout, scale=4.0, rough=0.35):
    """절차 타일 (복도 바닥 — 복도는 예전 방식으로 색까지 굽는다)"""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    b = nt.nodes['Principled BSDF']
    b.inputs['Roughness'].default_value = rough
    tc = nt.nodes.new('ShaderNodeTexCoord')
    brick = nt.nodes.new('ShaderNodeTexBrick')
    brick.offset = 0.0
    brick.inputs['Scale'].default_value = scale
    brick.inputs['Brick Width'].default_value = 0.5
    brick.inputs['Row Height'].default_value = 0.5
    brick.inputs['Mortar Size'].default_value = 0.01
    brick.inputs['Color1'].default_value = hexc(color)
    brick.inputs['Color2'].default_value = hexc(color)
    brick.inputs['Mortar'].default_value = hexc(grout)
    nt.links.new(tc.outputs['Object'], brick.inputs['Vector'])
    nt.links.new(brick.outputs['Color'], b.inputs['Base Color'])
    return m


def build_house():
    """집 도면(20 × 13). 벽은 1.6 높이로 잘라 위에서 들여다보게 한다. 좌표는 기존 패널과 같다.
    가구는 실제 스캔 에셋, 바닥·벽·천은 Poly Haven PBR 재질."""
    begin_room('house')
    objs = []
    W, D, WALL, T = 20.0, 13.0, 1.6, 0.22
    objs.append(box(W, 0.3, D, (0, -0.15, 0), tex_mat('floor_oak', 'laminate_floor_02', 1.1), name='floor'))
    wall_m = tex_mat('wall_paint', 'painted_plaster_wall', 2.0)
    cap_m = mat('wall_cap', 0xfaf8f4, 0.7)
    walls = [(W, T, 0, -D / 2), (W, T, 0, D / 2), (T, D, -W / 2, 0), (T, D, W / 2, 0),
             (T, 4.6, -3.4, -D / 2 + 2.3), (3.2, T, -8.4, -D / 2 + 4.6)]
    for w, d, x, z in walls:
        objs.append(box(w, WALL, d, (x, WALL / 2, z), wall_m, bev=0.02))
        objs.append(box(w + 0.02, 0.03, d + 0.02, (x, WALL + 0.015, z), cap_m))
    # 서버실 바닥: 어두운 고무 매트
    objs.append(box(6.4, 0.02, 4.4, (-6.7, 0.01, -D / 2 + 2.3), mat('server_floor', 0x24272e, 0.55)))
    # 거실
    objs.append(box(6, 0.03, 3.4, (0.5, 0.015, 3.4), tex_mat('rug', 'rough_linen', 0.8, tint=0x46557a), bev=0.012))
    objs += import_asset('sofa_02', (0.5, 0, 5.3), math.pi, 2.0)
    objs += import_asset('throw_pillows_01', (0.5, 0.68, 5.45), math.pi, 1.7, realtime=True)
    objs += import_asset('modern_coffee_table_01', (0.5, 0, 3.4), math.pi / 2, 1.4)
    objs += import_asset('modern_wooden_cabinet', (0.5, 0, 0.95), 0, 1.15)
    objs.append(box(2.0, 1.15, 0.05, (0.5, 1.42, 0.85), mat('tv', 0x07080a, 0.15, 0.3), bev=0.01))
    objs += import_asset('side_table_01', (2.95, 0, 5.4), 0, 1.3)
    objs += import_asset('potted_plant_04', (2.95, 0.715, 5.4), 0.4, 2.2, realtime=True)
    # 스탠드 (전등갓은 발광 재질)
    lamp_m = mat('lamp_base', 0x2b2b2b, 0.3, 0.8)
    objs.append(cyl(0.18, 0.03, (4.6, 0.015, 4.8), lamp_m, seg=32, bev=0.01))
    objs.append(cyl(0.02, 2.3, (4.6, 1.15, 4.8), lamp_m, seg=12))
    objs.append(cyl(0.38, 0.45, (4.6, 2.5, 4.8), mat('lamp_shade', 0xffe6c2, 0.9, emission=0xffb86b, emission_strength=1.5),
                    seg=48, r2=0.22, cap=False))
    # 화분
    objs += import_asset('potted_plant_01', (-2.6, 0, 5.6), 0.8, 2.3, decimate=0.25, realtime=True)
    objs += import_asset('potted_plant_02', (8.9, 0, 5.6), 2.0, 2.6, decimate=0.5, realtime=True)
    # 침실(오른쪽 위): 침대 + 협탁
    walnut = mat('walnut', 0x5a3d2a, 0.45)
    linen = tex_mat('bed', 'rough_linen', 0.8, tint=0xe9e4da)
    objs.append(box(2.4, 0.4, 3.0, (4.3, 0.25, -4.3), walnut, bev=0.04))
    objs.append(box(2.3, 0.22, 2.9, (4.3, 0.55, -4.3), linen, bev=0.08))
    objs.append(box(2.4, 0.9, 0.12, (4.3, 0.7, -5.85), walnut, bev=0.03))
    for x in (3.7, 4.9):
        objs.append(box(0.8, 0.14, 0.45, (x, 0.72, -5.4), linen, bev=0.06))
    objs.append(box(2.32, 0.08, 1.6, (4.3, 0.68, -3.6), tex_mat('blanket', 'rough_linen', 0.8, tint=0x6d8aa6), bev=0.04))
    objs += import_asset('side_table_01', (2.55, 0, -5.45), 0, 1.15)
    # 햄스터 케이지 받침장 (위에 케이지가 올라간다: 상판 y=0.7)
    objs.append(box(3.4, 0.7, 1.7, (-1.2, 0.35, -4.6), mat('cabinet', 0xf3eee6, 0.5), bev=0.02))
    for x in (-2.05, -0.35):
        objs.append(box(0.02, 0.5, 0.02, (x, 0.35, -3.74), mat('handle', 0xb0a898, 0.3, 0.8)))
    # 화장실 자리 매트
    objs.append(box(2.6, 0.015, 2.6, (7.4, 0.008, -1.4), tex_mat('mat_grey', 'rough_linen', 0.8, tint=0x8a8f96), bev=0.01))
    return objs


def build_bath():
    """화장실 정면 장면: 벽(창문), 마루, 걸레받이, 화분, 액자. 화장실 본체는 props 에서 온다."""
    begin_room('room_bath')
    objs = []
    objs.append(box(14, 7, 0.2, (0, 3.2, -2.3), tex_mat('bath_wall', 'painted_plaster_wall', 2.0, tint=0xd5dde6), name='bath_wall'))
    # 창: 틀 + 창살 + 밝은 유리(발광)
    frame = mat('win_frame', 0xf6f6f4, 0.4)
    objs.append(box(2.3, 2.6, 0.06, (3.4, 3.4, -2.17), mat('win_glass', 0xfff4dc, 0.1, emission=0xfff1d6, emission_strength=2.2)))
    for x in (2.25, 3.4, 4.55):
        objs.append(box(0.08, 2.7, 0.12, (x, 3.4, -2.13), frame, bev=0.01))
    for y in (2.08, 3.4, 4.72):
        objs.append(box(2.38, 0.08, 0.12, (3.4, y, -2.13), frame, bev=0.01))
    objs.append(box(2.6, 0.06, 0.3, (3.4, 2.03, -2.05), frame, bev=0.015))  # 창턱
    objs.append(box(14, 0.12, 0.04, (0, 0.06, -2.18), mat('baseboard', 0xf4f2ee, 0.5), bev=0.01))
    objs.append(box(14, 0.1, 8, (0, -0.05, 1.5), tex_mat('bath_floor', 'laminate_floor_02', 1.1), name='bath_floor'))
    objs.append(box(3.4, 0.015, 3.0, (-0.4, 0.008, 0.2), tex_mat('bath_mat', 'rough_linen', 0.8, tint=0x9aa4ae), bev=0.01))
    objs += import_asset('potted_plant_02', (2.4, 0, -0.9), 0.5, 1.9, decimate=0.5, realtime=True)
    return objs


def build_den():
    """햄스터 케이지 장면: 벽, 마루, 케이지 받침, 철제 선반, 액자."""
    begin_room('room_den')
    objs = []
    objs.append(box(14, 7, 0.2, (0, 3, -2.6), tex_mat('den_wall', 'painted_plaster_wall', 2.0, tint=0xdbd0c1)))
    # 케이지 받침 (예전에는 패널 코드가 그렸다. 구워야 케이지 그림자가 진다)
    objs.append(box(4.3, 0.06, 2.2, (-0.3, -0.025, 0), mat('den_stand', 0xefe9df, 0.6), bev=0.01))
    objs.append(box(14, 0.12, 0.04, (0, 0.06, -2.48), mat('baseboard', 0xf4f2ee, 0.5), bev=0.01))
    objs.append(box(14, 0.1, 8, (0, -0.05, 1.5), tex_mat('den_floor', 'laminate_floor_02', 1.1)))
    objs += import_asset('steel_frame_shelves_01', (3.4, 0, -2.1), 0, 0.125)
    objs += import_asset('book_encyclopedia_set_01', (3.45, 2.0, -2.15), 0, 1.6, realtime=True)
    objs += import_asset('potted_plant_04', (2.2, 0, -1.7), 0.3, 3.6, realtime=True)
    return objs


def build_hall():
    """서버실 복도: 반짝이는 바닥, 천장 조명줄, 끝 벽. 랙은 props 에서 와서 패널 코드가 양쪽에 세운다."""
    objs = []
    objs.append(box(10, 0.1, 60, (0, -0.05, -22), tile_mat('hall_floor', 0x1c1b2e, 0x0d0c18, 1.6, 0.18), name='hall_floor'))
    objs.append(box(10, 0.1, 60, (0, 4.2, -22), mat('hall_ceiling', 0x0e0d18, 0.8)))
    for i in range(14):
        z = -i * 1.35
        objs.append(box(0.18, 0.04, 1.0, (0, 4.13, z), mat('hall_light', 0xd8d0ff, 0.5, emission=0xb7a8ff, emission_strength=3.0)))
    objs.append(box(10, 4.2, 0.2, (0, 2.1, -40), mat('hall_end', 0x0b0a14, 0.8)))
    return objs


# ---------------------------------------------------------------------------
# 굽기 (라이트맵): 여러 물체를 한 메시로 합치고, 실제 조명으로 비춘 결과를 텍스처 한 장에.
# Unity 의 정적 라이트맵과 같은 방식이다. 직접광 + 벽·바닥에 튕긴 간접광 + 소품이 드리우는 그림자가
# 모두 들어가서 패널은 조명 계산 없이 텍스처만 보여 준다(움직이는 소품만 실시간 조명).
#
# 텍스처에는 (색 × 빛 + 발광) / HEADROOM 을 sRGB 로 담는다. 패널은 emissive 로 HEADROOM 배를 곱해
# 1 을 넘는 밝은 곳(스탠드 주변, 창)을 되살리고, 블룸이 그 부분을 번지게 한다.
# ---------------------------------------------------------------------------

HEADROOM = 2.0   # src/scene/HouseScene.ts 의 BAKE_HEADROOM 과 같아야 한다


def light(kind, at, energy, color=0xffffff, size=0.1, target=None, angle=3.0):
    """kind: SUN | POINT | AREA. 굽기 동안만 쓰고 지운다"""
    ld = bpy.data.lights.new(f'bake_{kind}', kind)
    ld.energy = energy
    ld.color = hexc(color)[:3]
    if kind == 'SUN':
        ld.angle = math.radians(angle)
    elif kind == 'POINT':
        ld.shadow_soft_size = size
    elif kind == 'AREA':
        ld.size = size
    o = bpy.data.objects.new(ld.name, ld)
    o.location = P(*at)
    if target is not None:
        o.rotation_euler = (P(*target) - P(*at)).to_track_quat('-Z', 'Y').to_euler()
    link(o)
    return o


def set_world(color, strength):
    w = bpy.context.scene.world
    w.node_tree.nodes['Background'].inputs['Color'].default_value = hexc(color)
    w.node_tree.nodes['Background'].inputs['Strength'].default_value = strength


def clone_tree(root, at, rot_y=0.0, scale=1.0):
    """소품을 그림자 가림막으로 다시 쓴다: 메시 데이터를 공유하는 복제본을 만들어 옮긴다"""
    mapping = {}
    for o in collect(root):
        c = o.copy()
        bpy.context.scene.collection.objects.link(c)
        mapping[o] = c
    for o, c in mapping.items():
        if o.parent in mapping:
            c.parent = mapping[o.parent]
            # parent 를 바꾸면 역행렬이 초기화된다 → 원본 값을 되돌려 놓아야 드럼이 뜨지 않는다
            c.matrix_parent_inverse = o.matrix_parent_inverse.copy()
    top = mapping[root]
    top.location = P(*at)
    top.rotation_euler = (0, 0, rot_y)
    sx, sy, sz = scale if isinstance(scale, tuple) else (scale, scale, scale)
    top.scale = (sx, sz, sy)   # three (x, y, z) → Blender (x, z, y)
    return list(mapping.values())


def denoise(img):
    """구운 빛을 OIDN 으로 매끈하게 (컴포지터: 이미지 → Denoise → EXR). 실패하면 흐림으로 대신한다"""
    scene = bpy.context.scene
    w, h = img.size
    tmp = os.path.join(PREVIEW, f'_dn_{img.name}.exr')
    keep_hide = {o: o.hide_render for o in scene.objects}
    try:
        for o in scene.objects:
            o.hide_render = True
        scene.use_nodes = True
        nt = scene.node_tree
        nt.nodes.clear()
        src = nt.nodes.new('CompositorNodeImage')
        src.image = img
        dn = nt.nodes.new('CompositorNodeDenoise')
        dn.use_hdr = True
        dn.prefilter = 'ACCURATE'
        out = nt.nodes.new('CompositorNodeComposite')
        nt.links.new(src.outputs['Image'], dn.inputs['Image'])
        nt.links.new(dn.outputs['Image'], out.inputs['Image'])
        r = scene.render
        r.resolution_x, r.resolution_y, r.resolution_percentage = w, h, 100
        r.image_settings.file_format = 'OPEN_EXR'
        r.image_settings.color_depth = '32'
        r.filepath = tmp
        samples = scene.cycles.samples
        scene.cycles.samples = 1
        bpy.ops.render.render(write_still=True)
        scene.cycles.samples = samples
        res = bpy.data.images.load(tmp)
        px = np.array(res.pixels[:]).reshape(h, w, 4)
        bpy.data.images.remove(res)
        os.remove(tmp)
        print(f'  denoise {img.name}: OIDN')
        return px
    except Exception as e:  # noqa: BLE001
        print(f'  denoise {img.name}: OIDN 실패 ({e}) → 흐림')
        px = np.array(img.pixels[:]).reshape(h, w, 4)
        for _ in range(2):
            px = (px + np.roll(px, 1, 0) + np.roll(px, -1, 0)) / 3
            px = (px + np.roll(px, 1, 1) + np.roll(px, -1, 1)) / 3
        return px
    finally:
        scene.use_nodes = False
        r = scene.render
        r.image_settings.file_format = 'PNG'
        r.image_settings.color_depth = '8'
        for o, v in keep_hide.items():
            o.hide_render = v


def to_srgb(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1 / 2.4) - 0.055)


def bake_group(objs, name, size, lights=(), occluders=(), world=(0x000000, 0.0), key=0.8, samples=None):
    """objs 를 합쳐 라이트맵을 굽는다.
    lights: 굽기용 조명 오브젝트 / occluders: 그림자만 드리우는 소품(굽지 않는다)
    key: 노출 맞추기. 중간 밝기(선형)가 이 값이 되게 전체를 곱한다"""
    scene = bpy.context.scene
    samples = samples or BAKE_SAMPLES
    bpy.ops.object.select_all(action='DESELECT')
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.convert(target='MESH')  # 모디파이어 적용
    bpy.ops.object.join()
    o = bpy.context.object
    o.name = name
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    # 바닥 근처의 아래를 향한 면(바닥판·러그·가구 밑면)은 어느 카메라에도 안 보인다. 텍스처 자리만 차지하니 지운다
    bm = bmesh.new()
    bm.from_mesh(o.data)
    mw = o.matrix_world
    hidden = [f for f in bm.faces if f.normal.z < -0.7 and (mw @ f.calc_center_median()).z < 0.3]
    bmesh.ops.delete(bm, geom=hidden, context='FACES')
    bm.to_mesh(o.data)
    bm.free()
    # UV: 크기를 반영해 펼친다. 잡음 제거가 섬 경계를 넘지 않게 여백을 넉넉히
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.smart_project(angle_limit=math.radians(60), island_margin=0.006, scale_to_bounds=False)
    bpy.ops.uv.pack_islands(margin=0.005, rotate=True)
    bpy.ops.object.mode_set(mode='OBJECT')

    # 다른 방과 같이 쓰는 재질은 복사해서 쓴다 (구운 텍스처가 섞이지 않게)
    for i, m in enumerate(o.data.materials):
        o.data.materials[i] = m.copy()
    imgs = {k: bpy.data.images.new(f'{name}_{k}', size, size, alpha=False, float_buffer=True) for k in ('color', 'light', 'emit')}
    nodes = []
    for m in o.data.materials:
        n = m.node_tree.nodes.new('ShaderNodeTexImage')
        nodes.append((m, n))
        m.node_tree.nodes.active = n

    # 이 방과 조명, 가림막만 보이게
    keep = {o, *lights, *occluders}
    for x in scene.objects:
        x.hide_render = x not in keep
    set_world(*world)
    bpy.ops.object.select_all(action='DESELECT')
    o.select_set(True)
    bpy.context.view_layer.objects.active = o

    def bake(kind, n_samples, **kw):
        for _, n in nodes:
            n.image = imgs[kind]
        scene.cycles.samples = n_samples
        t0 = __import__('time').time()
        bpy.ops.object.bake(type='DIFFUSE' if kind != 'emit' else 'EMIT', margin=12, use_clear=True, **kw)
        print(f'  bake {name}/{kind}: {__import__("time").time() - t0:.0f}s')

    bake('color', 1, pass_filter={'COLOR'})
    bake('light', samples, pass_filter={'DIRECT', 'INDIRECT'})
    bake('emit', 1)

    col = np.array(imgs['color'].pixels[:]).reshape(size, size, 4)[..., :3]
    lit = denoise(imgs['light'])[..., :3]
    emi = np.array(imgs['emit'].pixels[:]).reshape(size, size, 4)[..., :3]
    beauty = col * lit
    lum = beauty.mean(axis=2)
    used = lum[lum > 1e-4]
    # 중간 밝기를 key 에 맞춘다 (밝은 쪽 기준이면 스탠드·조명 바로 옆이 전체 노출을 끌어내린다)
    gain = min(30.0, key / max(1e-4, np.percentile(used, 50))) if used.size else 1.0
    beauty = beauty * gain + emi
    print(f'  {name}: gain {gain:.2f}, p50 {np.percentile(used * gain, 50):.2f}, p99 {np.percentile(used * gain, 99):.2f}')
    out = np.ones((size, size, 4))
    out[..., :3] = to_srgb(beauty / HEADROOM)
    # 바이트 이미지의 pixels 는 sRGB 값 그대로 저장된다
    tex = bpy.data.images.new(f'{name}_baked', size, size, alpha=False)
    tex.pixels[:] = out.ravel()
    tex.file_format = 'JPEG'
    for k in imgs.values():
        bpy.data.images.remove(k)
    for x in lights:
        bpy.data.objects.remove(x, do_unlink=True)
    for x in occluders:
        x.hide_render = True

    # 재질을 구운 텍스처로 바꾼다 (거칠기·금속·발광은 원래 값 유지)
    for m, n in nodes:
        nt = m.node_tree
        b = nt.nodes['Principled BSDF']
        for l in list(b.inputs['Base Color'].links):
            nt.links.remove(l)
        n.image = tex
        n.interpolation = 'Linear'
        nt.links.new(n.outputs['Color'], b.inputs['Base Color'])
        for l in list(b.inputs['Roughness'].links):
            nt.links.remove(l)
        for l in list(b.inputs['Normal'].links):
            nt.links.remove(l)
        # 발광은 텍스처에 이미 들어갔다 (glTF 로 나가면 패널에서 두 번 더해진다)
        b.inputs['Emission Strength'].default_value = 0.0
    o.hide_render = True
    return o


# ---------------------------------------------------------------------------
# 라이트맵 굽기 (집·화장실·햄스터 방).
# 가구는 원래 재질(스캔 텍스처의 색·법선·거칠기)과 UV 를 그대로 두고, 빛만 두 번째 UV('lightmap')에 굽는다.
# 패널은 색 텍스처 × 라이트맵 × LIGHTMAP_HEADROOM 으로 그린다. 가까이 봐도 재질이 선명하다.
# 라이트맵 이미지는 작은 판 lm_<이름> 에 실어 같은 glb 로 내보낸다.
# ---------------------------------------------------------------------------

LIGHTMAP_HEADROOM = 8.0   # src/scene/HouseScene.ts 의 LIGHTMAP_HEADROOM 과 같아야 한다


def carrier(name, img):
    """이미지를 glb 에 싣는 작은 판 (패널이 이름으로 찾아 텍스처만 꺼내고 지운다)"""
    bpy.ops.mesh.primitive_plane_add(size=0.01, location=(0, 0, -50))
    o = bpy.context.object
    o.name = name
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    t = m.node_tree.nodes.new('ShaderNodeTexImage')
    t.image = img
    m.node_tree.links.new(t.outputs['Color'], m.node_tree.nodes['Principled BSDF'].inputs['Base Color'])
    o.data.materials.append(m)
    return o


LAYOUT = '--layout' in sys.argv   # 굽지 않고 패널 카메라 자리에서 Cycles 로 찍어 배치만 확인


def prep_uv(objs):
    """반복 재질은 실제 크기로 UV 를 깐다. UV 가 없거나 여러 개인 메시는 하나('UVMap')로 맞춘다"""
    for x in objs:
        tm = next((m['tile_m'] for m in x.data.materials if m and m.get('tile_m')), None)
        if tm:
            box_uv(x, tm)
        if not x.data.uv_layers:
            x.data.uv_layers.new(name='UVMap')
        x.data.uv_layers[0].name = 'UVMap'


def layout_shot(objs, name, lights, occluders, world, cam):
    scene = bpy.context.scene
    prep_uv(objs)
    keep = {*objs, *lights, *occluders}
    for x in scene.objects:
        x.hide_render = x not in keep and x.type != 'EMPTY'
    set_world(*world)
    c = bpy.data.objects.get('lcam') or bpy.data.objects.new('lcam', bpy.data.cameras.new('lcam'))
    link(c)
    c.location = P(*cam[0])
    c.rotation_euler = (P(*cam[1]) - c.location).to_track_quat('-Z', 'Y').to_euler()
    c.data.sensor_fit = 'VERTICAL'
    c.data.angle = math.radians(40)
    scene.camera = c
    scene.render.resolution_x, scene.render.resolution_y, scene.render.resolution_percentage = 1100, 700, 100
    scene.cycles.samples = 32
    scene.cycles.use_denoising = True
    scene.view_settings.view_transform = 'AgX'
    scene.render.image_settings.file_format = 'PNG'
    scene.render.filepath = os.path.join(PREVIEW, f'layout_{name}.png')
    bpy.ops.render.render(write_still=True)
    print('layout', name)
    for x in lights:
        bpy.data.objects.remove(x, do_unlink=True)
    for x in (*objs, *occluders):
        x.hide_render = True


def bake_lightmap(objs, name, size, lights=(), occluders=(), world=(0x000000, 0.0), key=0.8, samples=None, cam=None):
    if LAYOUT:
        return layout_shot(objs, name, lights, occluders, world, cam)
    scene = bpy.context.scene
    samples = samples or BAKE_SAMPLES
    prep_uv(objs)
    bpy.ops.object.select_all(action='DESELECT')
    for x in objs:
        x.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.convert(target='MESH')
    bpy.ops.object.join()
    o = bpy.context.object
    o.name = name
    o.parent = None
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    bm = bmesh.new()
    bm.from_mesh(o.data)
    hidden = [f for f in bm.faces if f.normal.z < -0.7 and (o.matrix_world @ f.calc_center_median()).z < 0.3]
    bmesh.ops.delete(bm, geom=hidden, context='FACES')
    bm.to_mesh(o.data)
    bm.free()
    while len(o.data.uv_layers) > 1:
        o.data.uv_layers.remove(o.data.uv_layers[-1])
    lm_uv = o.data.uv_layers.new(name='lightmap')
    o.data.uv_layers['UVMap'].active_render = True   # 재질 텍스처는 원래 UV 로
    o.data.uv_layers.active = lm_uv                  # 굽기·펼치기는 라이트맵 UV 로
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=0.002, scale_to_bounds=False)
    bpy.ops.uv.pack_islands(margin=0.002, rotate=True)
    bpy.ops.object.mode_set(mode='OBJECT')

    for i, m in enumerate(o.data.materials):
        o.data.materials[i] = m.copy()
    imgs = {k: bpy.data.images.new(f'{name}_{k}', size, size, alpha=False, float_buffer=True) for k in ('color', 'light')}
    nodes = []
    for m in o.data.materials:
        n = m.node_tree.nodes.new('ShaderNodeTexImage')
        uvn = m.node_tree.nodes.new('ShaderNodeUVMap')
        uvn.uv_map = 'lightmap'
        m.node_tree.links.new(uvn.outputs['UV'], n.inputs['Vector'])
        nodes.append((m, n, uvn))
        m.node_tree.nodes.active = n

    keep = {o, *lights, *occluders}
    for x in scene.objects:
        x.hide_render = x not in keep
    set_world(*world)
    bpy.ops.object.select_all(action='DESELECT')
    o.select_set(True)
    bpy.context.view_layer.objects.active = o

    import time
    for kind, n_samples, passes in (('color', 1, {'COLOR'}), ('light', samples, {'DIRECT', 'INDIRECT'})):
        for _, n, _ in nodes:
            n.image = imgs[kind]
        scene.cycles.samples = n_samples
        t0 = time.time()
        bpy.ops.object.bake(type='DIFFUSE', pass_filter=passes, margin=12, use_clear=True)
        print(f'  bake {name}/{kind}: {time.time() - t0:.0f}s')

    col = np.array(imgs['color'].pixels[:]).reshape(size, size, 4)[..., :3]
    lit = denoise(imgs['light'])[..., :3]
    lum = (col * lit).mean(axis=2)
    used = lum[lum > 1e-4]
    gain = min(30.0, key / max(1e-4, np.percentile(used, 50))) if used.size else 1.0
    lit = lit * gain
    print(f'  {name}: gain {gain:.2f}, light p50 {np.percentile(lit[lum > 1e-4], 50):.2f}, p99 {np.percentile(lit[lum > 1e-4], 99):.2f}')
    out = np.ones((size, size, 4))
    out[..., :3] = to_srgb(lit / LIGHTMAP_HEADROOM)
    lm = bpy.data.images.new(f'lm_{name}', size, size, alpha=False)
    lm.pixels[:] = out.ravel()
    lm.file_format = 'JPEG'
    for m, n, uvn in nodes:
        m.node_tree.nodes.remove(n)
        m.node_tree.nodes.remove(uvn)
    for k in imgs.values():
        bpy.data.images.remove(k)
    for x in lights:
        bpy.data.objects.remove(x, do_unlink=True)
    for x in occluders:
        x.hide_render = True
    o.hide_render = True
    o['carriers'] = [carrier(f'lm_{name}', lm).name]
    o['lightmap'] = lm.name
    return o


def with_carriers(objs):
    out = list(objs)
    for o in objs:
        out += [bpy.data.objects[n] for n in [*o.get('carriers', []), *o.get('rt', [])]]
    return out


# ---------------------------------------------------------------------------
# 내보내기 / 미리보기
# ---------------------------------------------------------------------------

def export(objs, fname):
    bpy.ops.object.select_all(action='DESELECT')
    for o in objs:
        o.select_set(True)
    path = os.path.join(OUT, fname)
    bpy.ops.export_scene.gltf(
        filepath=path, export_format='GLB', use_selection=True, export_apply=True,
        export_image_format='JPEG', export_jpeg_quality=82, export_yup=True,
        export_texcoords=True, export_normals=True, export_materials='EXPORT',
        export_cameras=False, export_lights=False, export_extras=False, export_animations=False,
    )
    print(f'{fname}: {os.path.getsize(path) / 1024:.0f} KB')


def hide_all_but(keep):
    keep = set(keep)
    for o in bpy.context.scene.objects:
        o.hide_render = o not in keep


def preview(objs, fname, cam_pos, look, fov=40, size=(960, 600), world=0x20242c, sun=(-8, 16, 10), strength=3.0):
    """패널의 카메라와 같은 위치에서 Cycles 로 찍어 본다 (모양/비율 확인용)"""
    scene = bpy.context.scene
    hide_all_but(objs)
    cam = bpy.data.objects.get('pcam') or bpy.data.objects.new('pcam', bpy.data.cameras.new('pcam'))
    link(cam)
    cam.location = P(*cam_pos)
    d = P(*look) - cam.location
    cam.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()
    cam.data.sensor_fit = 'VERTICAL'
    cam.data.angle = math.radians(fov)
    scene.camera = cam
    sl = bpy.data.objects.get('psun') or bpy.data.objects.new('psun', bpy.data.lights.new('psun', 'SUN'))
    link(sl)
    sl.data.energy = strength
    sl.data.angle = math.radians(8)
    sl.rotation_euler = (P(0, 0, 0) - P(*sun)).to_track_quat('-Z', 'Y').to_euler()
    sl.hide_render = False
    scene.world.node_tree.nodes['Background'].inputs['Color'].default_value = hexc(world)
    scene.world.node_tree.nodes['Background'].inputs['Strength'].default_value = 0.8
    scene.render.resolution_x, scene.render.resolution_y = size
    scene.cycles.samples = 48
    scene.render.filepath = os.path.join(PREVIEW, fname)
    bpy.ops.render.render(write_still=True)
    print('preview', fname)


def lit_room(build, name, size, lights, occ, cam, **kw):
    """방을 짓고(실시간 에셋은 가림막으로 넘기고) 라이트맵을 굽는다"""
    objs = build()
    rt = list(ROOM['rt'])
    o = bake_lightmap(objs, name, size, lights, [*occ, *rt], cam=cam, **kw)
    if o is not None:
        o['rt'] = [x.name for x in rt]
    return o


def bake_house(p, size, samples):
    """밤 장면: 달빛(창 없이 위에서) + 스탠드 + 서버실 보랏빛. 소품 위치는 HouseScene.buildHouse 와 같다"""
    occ = []
    for x in (-8.4, -7.2, -6.0):
        occ += clone_tree(p['rack'], (x, 0, -5.2))
    occ += clone_tree(p['cage'], (-1.2, 0.7, -4.6))
    occ += clone_tree(p['litter'], (7.4, 0, -1.4), -math.pi / 2.4, 0.95)
    occ += clone_tree(p['cat'], (3.3, 0, 3.6), 0.6)
    lights = [
        light('SUN', (-8, 16, 10), 1.1, 0xcfe0ff, target=(0, 0, 0), angle=2),
        light('POINT', (4.6, 2.45, 4.8), 260, 0xffb070, size=0.12),
        light('POINT', (-7.2, 1.8, -4.0), 160, 0x8f7dff, size=0.3),
        light('POINT', (0.5, 1.1, 1.4), 25, 0x6f8fff, size=0.6),   # TV 화면 빛
    ]
    return lit_room(build_house, 'house', size, lights, occ, ((1.5, 17.5, 15.5), (0, 0, -0.6)),
                    world=(0x1c2740, 0.45), key=0.32, samples=samples)


def bake_rooms(p, size, samples):
    bath = lit_room(build_bath, 'room_bath', size,
                    [light('SUN', (4, 6, 5), 3.2, 0xfff1dc, target=(0, 0, 0), angle=4)],
                    clone_tree(p['litter'], (-0.4, 0, 0), 0, 1.35), ((0.7, 2.0, 6.3), (0.9, 1.25, 0)),
                    world=(0xdfe8f2, 1.1), key=0.55, samples=samples)
    den = lit_room(build_den, 'room_den', size,
                   [light('SUN', (-3, 6, 4), 3.2, 0xfff1dc, target=(0, 0, 0), angle=4)],
                   clone_tree(p['cage'], (-0.3, 0, 0), 0, 1.25), ((0.6, 2.3, 5.0), (0.9, 0.8, 0)),
                   world=(0xe8e0d2, 1.1), key=0.5, samples=samples)
    if LAYOUT:
        return bath, den, None
    occ, lights = [], []
    for i in range(14):
        for side in (-1, 1):
            occ += clone_tree(p['rack'], (side * 2.1, 0, -i * 1.35), math.pi / 2 if side < 0 else -math.pi / 2, (1.3, 1.45, 1.3))
        if i % 2 == 0:
            lights.append(light('POINT', (0, 3.2, -i * 1.35), 260, 0x7d63ff, size=0.3))
    hall = bake_group(build_hall(), 'room_hall', size, lights, occ, world=(0x0a0718, 0.25), key=0.22, samples=samples)
    return bath, den, hall


def main():
    want_preview = '--preview' in sys.argv
    fast = '--fast' in sys.argv        # 노출 맞출 때: 작은 텍스처, 적은 샘플
    only = [a.split('=', 1)[1] for a in sys.argv if a.startswith('--only=')]
    samples = 24 if fast else BAKE_SAMPLES
    bpy.ops.wm.read_factory_settings(use_empty=True)
    addon_utils.enable('cycles')
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.use_denoising = want_preview
    scene.render.film_transparent = False
    scene.world = bpy.data.worlds.new('world')
    scene.world.use_nodes = True
    scene.world.light_settings.distance = 1.2   # AO 거리
    scene.view_settings.view_transform = 'AgX'
    os.makedirs(OUT, exist_ok=True)
    os.makedirs(PREVIEW, exist_ok=True)

    # 소품은 항상 만든다: 집과 방을 구울 때 그림자를 드리우는 가림막으로도 쓴다
    rack = make_rack()
    litter = make_litter()
    cage = make_cage()
    cat = make_cat()
    for r in (rack, litter, cage, cat):
        ensure_vcol(r)
    p = {'rack': rack, 'litter': litter, 'cage': cage, 'cat': cat}
    props = [o for r in (rack, litter, cage, cat) for o in collect(r)]
    if LAYOUT:
        if not only or 'house' in only:
            bake_house(p, 0, 0)
        if not only or 'rooms' in only:
            bake_rooms(p, 0, 0)
        return
    if not only or 'props' in only:
        export(props, 'props.glb')

    if not only or 'house' in only:
        house = bake_house(p, 1024 if fast else 2048, samples)
        export(with_carriers([house]), 'house.glb')
        if want_preview:
            dump_texture(house, 'house_tex.png')

    if not only or 'rooms' in only:
        rooms = bake_rooms(p, 512 if fast else 1536, samples)
        export(with_carriers(rooms), 'rooms.glb')
        if want_preview:
            for r in rooms:
                dump_texture(r, f'{r.name}_tex.png')


def dump_texture(o, fname):
    """구운 텍스처를 PNG 로 (노출 확인용)"""
    img = bpy.data.images[o['lightmap']] if 'lightmap' in o else o.data.materials[0].node_tree.nodes.active.image
    img.filepath_raw = os.path.join(PREVIEW, fname)
    img.file_format = 'PNG'
    img.save()
    print('preview', fname)


main()
