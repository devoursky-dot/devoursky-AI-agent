"""Build a checksummed command ZIP from JSON, embedding write_file contentFile inputs.
Usage: python -B v5/tools/make_command_zip.py spec.json output.zip
"""
import argparse
import hashlib
import io
import json
import pathlib
import sys
import zipfile
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'bridge'))
from protocol import MAX_ARTIFACT, MAX_EXPANDED, MAX_FILES, atomic_write, validate_zip


def build(spec_path, output):
    spec_path, output = pathlib.Path(spec_path).resolve(), pathlib.Path(output).resolve()
    obj = json.loads(spec_path.read_text('utf-8-sig'))
    actions = obj.get('actions')
    if not isinstance(actions, list) or not 1 <= len(actions) <= 100:
        raise ValueError('Expected 1..100 actions')
    prepared, payloads = [], []
    for index, action in enumerate(actions, 1):
        a = dict(action)
        source = a.pop('contentFile', None)
        if source is not None:
            if a.get('action') != 'write_file' or 'content' in a or 'contentEntry' in a:
                raise ValueError('contentFile is valid only for write_file without inline content')
            p = (spec_path.parent / source).resolve()
            if p.stat().st_size > 16 * 1024 * 1024:
                raise ValueError('Payload exceeds 16 MiB')
            data = p.read_bytes(); data.decode('utf-8-sig')
            entry = f'payload/{index:03d}.txt'
            payloads.append((entry, data))
            a.update(contentEntry=entry, contentSha256=hashlib.sha256(data).hexdigest())
        prepared.append(a)
    commands = {'schema': 'gnfl.commands/1', 'actions': prepared}
    buf = io.BytesIO()
    # ZIP_STORED avoids expansion-ratio rejection for highly repetitive source files.
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_STORED) as z:
        z.writestr('commands.json', json.dumps(commands, ensure_ascii=False, indent=2))
        for name, data in payloads: z.writestr(name, data)
    data = buf.getvalue()
    if len(data) > MAX_ARTIFACT: raise ValueError('Command ZIP exceeds 24 MiB')
    validate_zip(data)
    if output.exists(): raise FileExistsError(f'Refusing to overwrite {output}')
    atomic_write(output, data)
    return {'path': str(output), 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest(), 'action': 'exec_zip'}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('spec'); parser.add_argument('output')
    args = parser.parse_args()
    print(json.dumps(build(args.spec, args.output), ensure_ascii=False, indent=2))
