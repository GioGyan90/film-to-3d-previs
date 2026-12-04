"""Import a workbench GLB and save its editable Blender scene.

Run with Blender's Python in a background process:
blender --background --factory-startup --python-exit-code 1 \
  --python tools/import_blender_project.py -- scene.glb scene.blend
"""

import argparse
import json
import math
from pathlib import Path
import struct
import sys

import bpy


def load_metadata(source):
    with source.open('rb') as file:
        header = file.read(20)
        if len(header) != 20:
            raise ValueError('The file is missing its GLB header.')
        magic, version, length, json_length, json_type = struct.unpack('<4sIII4s', header)
        if (magic, version, json_type) != (b'glTF', 2, b'JSON') or not 0 < json_length <= length - 20:
            raise ValueError('The file is not a glTF 2.0 binary scene.')
        if length != source.stat().st_size:
            raise ValueError('The GLB file size does not match its header.')
        gltf = json.loads(file.read(json_length))

    document = gltf['scenes'][gltf.get('scene', 0)]
    metadata = document.get('extras', {}).get('studioBlender')
    if not metadata or metadata.get('version') != 1:
        raise ValueError('This GLB has no supported studio timeline. Use a Blender export from the workbench.')
    return metadata


def fcurves(action):
    if getattr(action, 'is_action_layered', False):
        for layer in action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    yield from bag.fcurves
    else:
        yield from action.fcurves


def restore_frame_numbers(import_fps, source_fps):
    # glTF time zero is workbench frame one. The baked channels have keys on whole frames.
    for action in bpy.data.actions:
        for curve in fcurves(action):
            for key in curve.keyframe_points:
                key.co.x = round(key.co.x * source_fps / import_fps) + 1
            curve.update()


def configure_cameras(scene, metadata):
    cameras = {
        obj.get('studioCameraId'): obj
        for obj in scene.objects if obj.type == 'CAMERA' and obj.get('studioCameraId')
    }
    for spec in metadata['cameras']:
        camera = cameras.get(spec['id'])
        if camera is None:
            raise RuntimeError(f"Missing imported camera {spec['id']!r}.")
        values = spec['fov']
        camera.data.sensor_fit = 'VERTICAL'
        for frame, fov in enumerate(values, 1):
            camera.data.lens = camera.data.sensor_height / (2 * math.tan(math.radians(fov) / 2))
            if len(values) > 1:
                camera.data.keyframe_insert(data_path='lens', frame=frame)
        if camera.data.animation_data and camera.data.animation_data.action:
            for curve in fcurves(camera.data.animation_data.action):
                for key in curve.keyframe_points:
                    key.interpolation = 'LINEAR'

    for cut in metadata['cuts']:
        camera = cameras[cut['cameraId']]
        marker = scene.timeline_markers.new(camera.name, frame=cut['frame'])
        marker.camera = camera
    scene.camera = cameras[metadata['cuts'][0]['cameraId']]


def convert(source, output):
    metadata = load_metadata(source)
    source_fps = metadata['fps']
    import_fps = max(1, round(source_fps))
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.name = metadata['title']
    scene.render.fps = import_fps
    scene.render.fps_base = 1.0
    scene.render.resolution_x, scene.render.resolution_y = metadata['resolution']
    scene.render.resolution_percentage = 100
    scene.frame_start = 1
    scene.frame_end = metadata['frameCount']
    scene.unit_settings.system = 'METRIC'
    result = bpy.ops.import_scene.gltf(filepath=str(source))
    if 'FINISHED' not in result:
        raise RuntimeError('Blender could not import the GLB.')

    scene = bpy.context.scene
    restore_frame_numbers(import_fps, source_fps)
    scene.render.fps_base = import_fps / source_fps
    scene.frame_start = 1
    scene.frame_end = metadata['frameCount']
    configure_cameras(scene, metadata)
    scene.frame_set(1)
    for screen in bpy.data.screens:
        for area in screen.areas:
            if area.type == 'VIEW_3D':
                area.spaces.active.region_3d.view_perspective = 'CAMERA'
    bpy.ops.wm.save_as_mainfile(filepath=str(output))
    print(f"Saved {output} ({scene.frame_end} frames at {source_fps:g} fps, {len(metadata['cuts'])} camera cuts)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path, help='GLB exported from the animation workbench')
    parser.add_argument('output', type=Path, help='destination Blender file')
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else [])
    if args.source.suffix.lower() != '.glb' or args.output.suffix.lower() != '.blend':
        parser.error('Use a .glb source path and a .blend output path.')
    if not args.output.resolve().parent.is_dir():
        parser.error('The output directory must already exist.')
    if args.output.exists():
        parser.error('The output already exists. Choose a new Blender file.')
    convert(args.source.resolve(), args.output.resolve())


if __name__ == '__main__':
    main()
