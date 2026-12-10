import json, sqlite3, hashlib, pathlib, datetime, urllib.request, urllib.parse, urllib.error

DB_PATH = pathlib.Path(r'C:\AI-agent\bridge\vault\Knowledge_DB\memory_index.sqlite')
TOPICS_DIR = pathlib.Path(r'C:\AI-agent\bridge\vault\Knowledge_DB\topics')
GLOBAL_MD_PATH = pathlib.Path(r'C:\AI-agent\bridge\vault\Knowledge_DB\GLOBAL_MEMORY_SUMMARY.md')
FB_CFG_PATH = pathlib.Path(r'C:\Users\이병우\.config\configstore\firebase-tools.json')

PROJECT_ID = 'devoursky-ai-agent'
BASE_DOC = f'https://firestore.googleapis.com/v1/projects/{PROJECT_ID}/databases/(default)/documents'
FB_CLIENT_ID = '563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com'
FB_CLIENT_SECRET = 'j9iVZfS8kkCEFUPaAeJV0sAi'

def _get_access_token():
    if not FB_CFG_PATH.exists():
        return ''
    cfg = json.loads(FB_CFG_PATH.read_text('utf-8'))
    tok = cfg.get('tokens') or {}
    rt = tok.get('refresh_token')
    if not rt:
        return tok.get('access_token', '')
    data = urllib.parse.urlencode({
        'client_id': FB_CLIENT_ID,
        'client_secret': FB_CLIENT_SECRET,
        'refresh_token': rt,
        'grant_type': 'refresh_token'
    }).encode('utf-8')
    req = urllib.request.Request('https://oauth2.googleapis.com/token', data=data, method='POST')
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.loads(r.read().decode('utf-8'))['access_token']

def _fs_req(token, method, url, body=None):
    if not token:
        return 0, {'error': 'no_token'}
    headers = {'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'}
    payload = json.dumps(body, ensure_ascii=False).encode('utf-8') if body is not None else None
    req = urllib.request.Request(url, data=payload, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            raw = r.read().decode('utf-8')
            return r.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as e:
        return e.code, {'error': e.read().decode('utf-8', errors='replace')[:400]}

def _s(v):
    return {'stringValue': str(v or '')}

def save_structured_memories(items):
    if not isinstance(items, list) or not items:
        return {'ok': False, 'error': 'items 배열이 비어 있습니다.'}
    now_dt = datetime.datetime.now()
    now_str = now_dt.strftime('%Y-%m-%d %H:%M:%S')
    token = ''
    try:
        token = _get_access_token()
    except Exception:
        pass

    saved_count = 0
    topics_touched = {}
    conn = sqlite3.connect(str(DB_PATH), timeout=20.0)
    try:
        for idx, raw in enumerate(items, 1):
            if not isinstance(raw, dict):
                continue
            outcome = str(raw.get('outcome') or '성공').strip()
            if outcome not in ('성공', '실패'):
                outcome = '실패' if '실패' in str(raw.get('title', '')) else '성공'
            slug = str(raw.get('topic_slug') or 'general-notes').strip().lower().replace(' ', '-')
            topic_title = str(raw.get('topic_title') or slug).strip()
            cat = str(raw.get('category') or 'knowledge').strip()
            title = str(raw.get('title') or '').strip()
            if not title:
                continue
            if not (title.startswith('[성공]') or title.startswith('[실패]')):
                title = f'[{outcome}] {title}'
            content = str(raw.get('content') or '').strip()
            ts = (now_dt + datetime.timedelta(seconds=idx)).strftime('%Y-%m-%d %H:%M:%S')
            h = hashlib.sha256(f'{cat}|{title}|{content}'.encode('utf-8')).hexdigest()

            cur = conn.execute('SELECT id FROM memories WHERE content_hash = ?', (h,)).fetchone()
            if cur:
                conn.execute('UPDATE memories SET created_at=?, source_pc=?, category=?, title=?, content=? WHERE id=?',
                             (ts, 'AI-Organize-v4', cat, title, content, cur[0]))
            else:
                conn.execute('INSERT INTO memories (created_at, source_pc, category, title, content, content_hash) VALUES (?, ?, ?, ?, ?, ?)',
                             (ts, 'AI-Organize-v4', cat, title, content, h))

            if token:
                _fs_req(token, 'PATCH', f'{BASE_DOC}/memories/{h}', {'fields': {
                    'created_at': _s(ts),
                    'source_pc': _s('AI-Organize-v4'),
                    'category': _s(cat),
                    'outcome': _s(outcome),
                    'topic_slug': _s(slug),
                    'title': _s(title),
                    'content': _s(content),
                    'content_hash': _s(h),
                    'updated_at': _s(ts)
                }})
            topics_touched.setdefault(slug, {'title': topic_title, 'items': []})['items'].append({
                'outcome': outcome, 'title': title, 'content': content
            })
            saved_count += 1
        conn.commit()
    finally:
        conn.close()

    TOPICS_DIR.mkdir(parents=True, exist_ok=True)
    for slug, info in topics_touched.items():
        md_file = TOPICS_DIR / f'{slug}.md'
        existing = md_file.read_text('utf-8') if md_file.exists() else f"# {info['title']}\n"
        add_lines = ['', f'## 🆕 추가 정리 ({now_str})']
        for it in info['items']:
            if it['title'] not in existing:
                add_lines.append(f"### {it['title']}")
                add_lines.append(it['content'])
                add_lines.append('')
        if len(add_lines) > 2:
            updated_md = existing.rstrip() + '\n' + '\n'.join(add_lines).strip() + '\n'
            md_file.write_text(updated_md, encoding='utf-8')
            if token:
                _fs_req(token, 'PATCH', f'{BASE_DOC}/summary_topics/{slug}', {'fields': {
                    'topic_slug': _s(slug),
                    'title': _s(info['title']),
                    'content': _s(updated_md),
                    'updated_at': _s(now_str)
                }})

    return {
        'ok': True,
        'savedCount': saved_count,
        'topics': list(topics_touched.keys()),
        'cloudSynced': bool(token),
        'portalUrl': 'https://devoursky-ai-agent.web.app/'
    }
