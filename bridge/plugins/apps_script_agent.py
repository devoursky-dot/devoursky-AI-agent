import json, re, subprocess, urllib.request

META = {
    'name': 'apps_script_agent',
    'description': '로컬 AI(qwen2.5-coder:7b)로 Apps Script(.gs) 코드를 생성하거나 Chrome(script.google.com)을 실행합니다.',
    'params': {
        'task': 'generate 또는 launch_chrome',
        'prompt': '생성할 Apps Script 기능 설명 (generate 시 필수)',
        'model': '기본 qwen2.5-coder:7b',
        'url': '열 URL (기본 https://script.google.com)'
    }
}

def _strip_fences(code):
    s = code.strip()
    m = re.match(r'^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n```\s*$', s)
    return m.group(1).strip() if m else s

def run(params):
    task = str(params.get('task') or 'generate').strip()
    if task == 'launch_chrome':
        url = str(params.get('url') or 'https://script.google.com').strip()
        chrome = r'C:\Program Files\Google\Chrome\Application\chrome.exe'
        args = [chrome, url]
        if params.get('profileDir'):
            args.append('--user-data-dir=' + str(params['profileDir']))
        p = subprocess.Popen(args, creationflags=0x08000000)
        return {'ok': True, 'task': 'launch_chrome', 'pid': p.pid, 'url': url}

    prompt = str(params.get('prompt') or '').strip()
    if not prompt:
        return {'ok': False, 'error': 'prompt is required for generate'}
    model = str(params.get('model') or 'qwen2.5-coder:7b')
    full_prompt = (
        'Google Apps Script (.gs) 파일에 바로 붙여넣을 수 있는 순수 JavaScript 코드만 작성하세요. '
        '설명이나 마크다운 없이 실행 가능한 함수 코드만 출력하세요. 요구사항:' + (chr(10) * 2) + prompt
    )
    body = json.dumps({'model': model, 'prompt': full_prompt, 'stream': False}).encode('utf-8')
    req = urllib.request.Request('http://127.0.0.1:11434/api/generate', data=body, headers={'Content-Type': 'application/json'}, method='POST')
    with urllib.request.urlopen(req, timeout=120) as resp:
        data = json.loads(resp.read().decode('utf-8'))
    code = _strip_fences(data.get('response', ''))
    return {'ok': True, 'task': 'generate', 'model': data.get('model', model), 'code': code, 'length': len(code)}
