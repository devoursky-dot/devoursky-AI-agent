import json, urllib.request

META = {
    'name': 'local_ai_summarize',
    'description': '로컬 Ollama 모델(qwen2.5-coder:7b 등)로 텍스트를 3줄 요약합니다.',
    'params': {'text': '요약할 텍스트', 'model': '기본 qwen2.5-coder:7b'}
}

def run(params):
    text = str(params.get('text') or '').strip()
    if not text:
        return {'ok': False, 'error': 'text is required'}
    model = str(params.get('model') or 'qwen2.5-coder:7b')
    prompt = '다음 내용을 핵심 결정사항, 변경된 파일, 다음 할 일 3줄로 한국어 요약하세요:' + (chr(10) * 2) + text[:8000]
    body = json.dumps({'model': model, 'prompt': prompt, 'stream': False}).encode('utf-8')
    req = urllib.request.Request('http://127.0.0.1:11434/api/generate', data=body, headers={'Content-Type': 'application/json'}, method='POST')
    with urllib.request.urlopen(req, timeout=90) as resp:
        data = json.loads(resp.read().decode('utf-8'))
    return {'ok': True, 'model': data.get('model', model), 'summary': data.get('response', '').strip()}
