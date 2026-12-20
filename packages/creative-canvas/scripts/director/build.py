"""Run with blender -b --factory-startup --python-exit-code 1 -P build.py."""
from pathlib import Path
import sys

import bpy
import bmesh
from mathutils import Matrix

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.dont_write_bytecode = True
import environment
import people
import vehicles

MODELS = {
    people: ['person', 'person-tall', 'person-child', 'person-seated'],
    vehicles: ['car', 'van', 'bus', 'bicycle'],
    environment: ['house', 'store', 'building', 'tree', 'pine', 'bench', 'lamp'],
}
# Subtle variations in value make silhouettes legible even without textures.
PALETTE = {
    'ivory': 'EDEBE3', 'pale': 'D3D6D7', 'coat': 'AEBECD', 'slate': '697A90',
    'graphite': '374354', 'glass': '51657D', 'chrome': 'C5D4DB', 'accent': 'C8816A',
    'skin': 'E9C6AF', 'hair': '554C4C', 'warm': 'BD9680', 'light': 'FFF2C9',
    'leaf': '808F80', 'fern': '95A794', 'sage': 'B2C1A8',
}


def linear(channel):
    value = int(channel, 16) / 255
    return value/12.92 if value <= .04045 else ((value + .055)/1.055)**2.4


def bake(kind, parts):
    # Collapse object hierarchies and modifiers into one local mesh per asset.
    # Authoring origins differ, but every imported model rests exactly at y=0.
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    bpy.ops.object.select_all(action='DESELECT')
    baked = []
    for part in parts:
        if part.type not in ('MESH', 'CURVE'):
            continue
        evaluated = part.evaluated_get(depsgraph)
        data = bpy.data.meshes.new_from_object(evaluated, depsgraph=depsgraph)
        data.transform(evaluated.matrix_world)
        obj = bpy.data.objects.new('Part', data)
        bpy.context.collection.objects.link(obj)
        obj.select_set(True)
        baked.append(obj)
    for part in parts:
        bpy.data.objects.remove(part, do_unlink=True)
    bpy.context.view_layer.objects.active = baked[0]
    bpy.ops.object.join()
    model = bpy.context.object
    model.name = model.data.name = kind
    model.data.transform(Matrix.Translation((0,0,-min(v.co.z for v in model.data.vertices))))
    bm = bmesh.new()
    bm.from_mesh(model.data)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    bm.to_mesh(model.data)
    bm.free()
    model.data.update()
    model.data.calc_loop_triangles()
    print(kind, tuple(round(x, 3) for x in model.dimensions), len(model.data.loop_triangles), 'triangles', flush=True)


def main():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for name, rgb in PALETTE.items():
        material = bpy.data.materials.new(name)
        material.diffuse_color = (*[linear(rgb[i:i+2]) for i in (0,2,4)],1)
        material.roughness = .32 if name in ('glass','chrome') else .84
        material.metallic = .35 if name == 'chrome' else 0
        # The GLB exporter reads the surface shader, not the solid viewport color.
        material.use_nodes = True
        shader = material.node_tree.nodes.get('Principled BSDF')
        shader.inputs['Base Color'].default_value = material.diffuse_color
        shader.inputs['Roughness'].default_value = material.roughness
        shader.inputs['Metallic'].default_value = material.metallic
    for builder, kinds in MODELS.items():
        for kind in kinds:
            before = set(bpy.context.scene.objects)
            builder.build(kind)
            bake(kind, [part for part in bpy.context.scene.objects if part not in before])
    output = HERE.parent.parent / 'src' / 'director-models.glb'
    bpy.ops.export_scene.gltf(filepath=str(output), export_format='GLB', export_yup=True,
                              export_texcoords=False, export_animations=False, export_cameras=False,
                              export_lights=False, export_extras=False, export_skins=False)


if __name__ == '__main__':
    main()
