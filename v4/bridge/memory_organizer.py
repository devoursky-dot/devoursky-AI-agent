import json, sqlite3, hashlib, pathlib, datetime, urllib.request, urllib.parse, urllib.error

DB_PATH = pathlib.Path(r'C:\AI-agent\bridge\vault\Knowledge_DB\memory_index.sqlite')
TOPICS_DIR = pathlib.Path(r'C:\AI-agent\bridge\vault\Knowledge_DB\topics')
GLOBAL_MD_PATH = pathlib.Path(r'C:\AI-agent\bridge\vault\Knowledge_DB\GLOBAL_MEMORY_SUMMARY.md')
FB_CFG_PATH = pathlib.Path(r'C:\Users\이병우\.config\configstore\firebase-tools.json')

PROJECT_ID = 'devoursky-ai-agent'
BASE_DOC = f'https://firestore.googleapis.com/v1/projects/{PROJECT_ID}/databases/(default)/documents'
FB_CLIENT_ID = '563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com'
FB_CLIENT_SECRET = 'j9iVZfS8kkCEFUPaAeJV0sAi'


def _ensure_schema(conn):
    cols = {r[1] for r in conn.execute('PRAGMA table_info(memories)').fetchall()}
    additions = [
        ('parent_category', "TEXT DEFAULT '미분류'"),
        ('sub_category', "TEXT DEFAULT '일반'"),
        ('keywords', "TEXT DEFAULT ''"),
        ('outcome', "TEXT DEFAULT '성공'"),
        ('updated_at', "TEXT DEFAULT ''"),
    ]
    for col_name, col_def in additions:
        if col_name not in cols:
            conn.execute(f'ALTER TABLE memories ADD COLUMN {col_name} {col_def}')
    conn.commit()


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


def _arr_s(items):
    return {'arrayValue': {'values': [{'stringValue': str(x)} for x in items if str(x).strip()]}}


def _norm_keywords(val):
    if isinstance(val, list):
        kws = [str(x).strip().lstrip('#') for x in val if str(x).strip()]
    else:
        kws = [x.strip().lstrip('#') for x in str(val or '').replace(';', ',').split(',') if x.strip()]
    seen = []
    for k in kws:
        if k not in seen:
            seen.append(k)
    return seen


def _make_doc_id(parent, sub, title):
    raw = f'{parent}|{sub}|{title}'.encode('utf-8')
    return hashlib.sha256(raw).hexdigest()[:24]


def get_memory_tree():
    conn = sqlite3.connect(str(DB_PATH), timeout=20.0)
    try:
        _ensure_schema(conn)
        rows = conn.execute(
            'SELECT content_hash, parent_category, sub_category, outcome, title, keywords, substr(content, 1, 140), updated_at '
            'FROM memories ORDER BY parent_category, sub_category, id'
        ).fetchall()
    finally:
        conn.close()

    tree = {}
    all_kws = set()
    for doc_id, parent, sub, outcome, title, kw_str, snippet, upd in rows:
        parent = (parent or '미분류').strip()
        sub = (sub or '일반').strip()
        kws = _norm_keywords(kw_str)
        all_kws.update(kws)
        tree.setdefault(parent, {}).setdefault(sub, []).append({
            'id': doc_id,
            'outcome': outcome or '성공',
            'title': title,
            'keywords': kws,
            'snippet': (snippet or '').replace('\n', ' ')[:120]
        })

    lines = [
        f'## 현재 클라우드 기억저장소 트리 목차 (총 {len(rows)}건)',
        f'- 등록된 키워드: ' + (', '.join(sorted(all_kws)) if all_kws else '없음'),
        ''
    ]
    for parent, subs in tree.items():
        p_cnt = sum(len(v) for v in subs.values())
        lines.append(f'### 📁 {parent} ({p_cnt}건)')
        for sub, items in subs.items():
            lines.append(f'- **{sub}** ({len(items)}건)')
            for it in items:
                kw_txt = ' '.join(f'#{k}' for k in it['keywords'][:5])
                lines.append(f"  - `{it['id']}` | [{it['outcome']}] {it['title']} {kw_txt}")
        lines.append('')

    return {
        'ok': True,
        'total': len(rows),
        'tree': tree,
        'keywords': sorted(all_kws),
        'markdown': '\n'.join(lines).strip()
    }


def _rebuild_summaries(conn, token, now_str):
    rows = conn.execute(
        'SELECT parent_category, sub_category, outcome, title, content, keywords '
        'FROM memories ORDER BY parent_category, sub_category, id'
    ).fetchall()

    by_parent = {}
    for parent, sub, outcome, title, content, kw_str in rows:
        p = (parent or '미분류').strip()
        s = (sub or '일반').strip()
        by_parent.setdefault(p, {}).setdefault(s, []).append({
            'outcome': outcome or '성공',
            'title': title,
            'content': content,
            'keywords': _norm_keywords(kw_str)
        })

    TOPICS_DIR.mkdir(parents=True, exist_ok=True)
    for old_md in TOPICS_DIR.glob('*.md'):
        old_md.unlink()

    if token:
        st, res = _fs_req(token, 'GET', f'{BASE_DOC}/summary_topics?pageSize=200')
        for d in (res.get('documents') or []):
            _fs_req(token, 'DELETE', f"https://firestore.googleapis.com/v1/{d['name']}")

    global_lines = [
        '# 글로벌 지식 트리 요약본',
        f'> 최종 갱신: {now_str} | 총 {len(rows)}건 | 상위항목 {len(by_parent)}개',
        ''
    ]

    for parent, subs in by_parent.items():
        slug = hashlib.md5(parent.encode('utf-8')).hexdigest()[:12]
        p_lines = [f'# 📁 {parent}', '']
        global_lines.append(f'## 📁 {parent}')
        for sub, items in subs.items():
            p_lines.append(f'## 📂 {sub}')
            global_lines.append(f'### {sub}')
            for it in items:
                kw_txt = ' '.join(f'`#{k}`' for k in it['keywords'])
                p_lines.append(f"### {it['title']}")
                if kw_txt:
                    p_lines.append(f'> 키워드: {kw_txt}')
                p_lines.append(it['content'])
                p_lines.append('')
                global_lines.append(f"- {it['title']} {kw_txt}")
        global_lines.append('')
        p_md = '\n'.join(p_lines).strip() + '\n'
        (TOPICS_DIR / f'{slug}.md').write_text(p_md, encoding='utf-8')
        if token:
            _fs_req(token, 'PATCH', f'{BASE_DOC}/summary_topics/{slug}', {'fields': {
                'topic_slug': _s(slug),
                'title': _s(parent),
                'content': _s(p_md),
                'updated_at': _s(now_str)
            }})

    global_md = '\n'.join(global_lines).strip() + '\n'
    GLOBAL_MD_PATH.write_text(global_md, encoding='utf-8')
    if token:
        _fs_req(token, 'PATCH', f'{BASE_DOC}/manuals/global_summary', {'fields': {
            'title': _s('글로벌 지식 트리 요약본'),
            'content': _s(global_md),
            'updated_at': _s(now_str)
        }})


def manage_memories(operations, replace_all=False):
    if not isinstance(operations, list):
        return {'ok': False, 'error': 'operations 배열이 필요합니다.'}

    now_dt = datetime.datetime.now()
    now_str = now_dt.strftime('%Y-%m-%d %H:%M:%S')
    token = ''
    try:
        token = _get_access_token()
    except Exception:
        pass

    counts = {'ADD': 0, 'UPDATE': 0, 'DELETE': 0, 'NOOP': 0}
    conn = sqlite3.connect(str(DB_PATH), timeout=20.0)
    try:
        _ensure_schema(conn)

        if replace_all:
            conn.execute('DELETE FROM memories')
            try:
                conn.execute("DELETE FROM sqlite_sequence WHERE name='memories'")
            except Exception:
                pass
            if token:
                st, res = _fs_req(token, 'GET', f'{BASE_DOC}/memories?pageSize=300')
                for d in (res.get('documents') or []):
                    _fs_req(token, 'DELETE', f"https://firestore.googleapis.com/v1/{d['name']}")

        for idx, raw in enumerate(operations, 1):
            if not isinstance(raw, dict):
                continue
            op = str(raw.get('op') or 'ADD').strip().upper()
            if op == 'NOOP':
                counts['NOOP'] += 1
                continue

            ts = (now_dt + datetime.timedelta(seconds=idx)).strftime('%Y-%m-%d %H:%M:%S')

            if op == 'DELETE':
                target_id = str(raw.get('id') or '').strip()
                if not target_id:
                    continue
                conn.execute('DELETE FROM memories WHERE content_hash = ?', (target_id,))
                if token:
                    _fs_req(token, 'DELETE', f'{BASE_DOC}/memories/{target_id}')
                counts['DELETE'] += 1
                continue

            parent = str(raw.get('parent_category') or 'AI-에이전트').strip()
            sub = str(raw.get('sub_category') or '일반').strip()
            outcome = str(raw.get('outcome') or '성공').strip()
            if outcome not in ('성공', '실패'):
                outcome = '실패' if '실패' in str(raw.get('title', '')) else '성공'
            cat = str(raw.get('category') or 'knowledge').strip()
            title = str(raw.get('title') or '').strip()
            if not title:
                continue
            if not (title.startswith('[성공]') or title.startswith('[실패]')):
                title = f'[{outcome}] {title}'
            content = str(raw.get('content') or '').strip()
            kws = _norm_keywords(raw.get('keywords'))
            kw_str = ', '.join(kws)

            if op == 'UPDATE' and str(raw.get('id') or '').strip():
                doc_id = str(raw.get('id')).strip()
                cur = conn.execute('SELECT id FROM memories WHERE content_hash = ?', (doc_id,)).fetchone()
                if cur:
                    conn.execute(
                        'UPDATE memories SET parent_category=?, sub_category=?, keywords=?, outcome=?, category=?, title=?, content=?, updated_at=?, source_pc=? WHERE content_hash=?',
                        (parent, sub, kw_str, outcome, cat, title, content, ts, 'AI-Curator-v5', doc_id)
                    )
                    counts['UPDATE'] += 1
                else:
                    conn.execute(
                        'INSERT INTO memories (created_at, source_pc, category, title, content, content_hash, parent_category, sub_category, keywords, outcome, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                        (ts, 'AI-Curator-v5', cat, title, content, doc_id, parent, sub, kw_str, outcome, ts)
                    )
                    counts['ADD'] += 1
            else:
                doc_id = str(raw.get('id') or '').strip() or _make_doc_id(parent, sub, title)
                cur = conn.execute('SELECT id FROM memories WHERE content_hash = ?', (doc_id,)).fetchone()
                if cur:
                    conn.execute(
                        'UPDATE memories SET parent_category=?, sub_category=?, keywords=?, outcome=?, category=?, title=?, content=?, updated_at=?, source_pc=? WHERE content_hash=?',
                        (parent, sub, kw_str, outcome, cat, title, content, ts, 'AI-Curator-v5', doc_id)
                    )
                    counts['UPDATE'] += 1
                else:
                    conn.execute(
                        'INSERT INTO memories (created_at, source_pc, category, title, content, content_hash, parent_category, sub_category, keywords, outcome, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                        (ts, 'AI-Curator-v5', cat, title, content, doc_id, parent, sub, kw_str, outcome, ts)
                    )
                    counts['ADD'] += 1

            if token:
                _fs_req(token, 'PATCH', f'{BASE_DOC}/memories/{doc_id}', {'fields': {
                    'created_at': _s(ts),
                    'updated_at': _s(ts),
                    'source_pc': _s('AI-Curator-v5'),
                    'category': _s(cat),
                    'parent_category': _s(parent),
                    'sub_category': _s(sub),
                    'keywords': _arr_s(kws),
                    'keywords_text': _s(kw_str),
                    'outcome': _s(outcome),
                    'title': _s(title),
                    'content': _s(content),
                    'content_hash': _s(doc_id)
                }})

        conn.commit()
        _rebuild_summaries(conn, token, now_str)
    finally:
        conn.close()

    return {
        'ok': True,
        'counts': counts,
        'cloudSynced': bool(token),
        'portalUrl': 'https://devoursky-ai-agent.web.app/'
    }


def save_structured_memories(items):
    ops = []
    for it in (items or []):
        if isinstance(it, dict):
            d = dict(it)
            d.setdefault('op', 'ADD')
            ops.append(d)
    return manage_memories(ops, replace_all=False)

def search_memories(query="", parent_category="", sub_category="", outcome="", limit=10):
    conn = sqlite3.connect(str(DB_PATH), timeout=20.0)
    try:
        _ensure_schema(conn)
        rows = conn.execute(
            "SELECT content_hash, parent_category, sub_category, outcome, category, title, content, keywords, updated_at "
            "FROM memories ORDER BY parent_category, sub_category, id"
        ).fetchall()
    finally:
        conn.close()
    q_terms = [t.strip().lower() for t in str(query or "").split() if t.strip()]
    p_f = str(parent_category or "").strip().lower()
    s_f = str(sub_category or "").strip().lower()
    o_f = str(outcome or "").strip()
    scored = []
    for doc_id, parent, sub, out, cat, title, content, kw_str, upd in rows:
        p_l = (parent or "").lower()
        s_l = (sub or "").lower()
        if p_f and p_f not in p_l:
            continue
        if s_f and s_f not in s_l:
            continue
        if o_f and out != o_f:
            continue
        hay_title = f"{parent} {sub} {title} {kw_str}".lower()
        hay_body = (content or "").lower()
        score = 0
        if not q_terms:
            score = 1
        else:
            for t in q_terms:
                if t in hay_title:
                    score += 5
                elif t in hay_body:
                    score += 2
        if score > 0:
            scored.append((score, {
                "id": doc_id,
                "parent_category": parent,
                "sub_category": sub,
                "outcome": out,
                "category": cat,
                "keywords": _norm_keywords(kw_str),
                "title": title,
                "content": content,
                "updated_at": upd,
                "score": score
            }))
    scored.sort(key=lambda x: (-x[0], x[1]["parent_category"], x[1]["sub_category"]))
    items = [x[1] for x in scored[:int(limit or 10)]]
    return {"ok": True, "count": len(items), "items": items}


def get_project_brief(project=""):
    res = search_memories(query=project, limit=12)
    items = res.get("items") or []
    lines = [f"# 프로젝트 브리프 조회 결과: {project or '전체'} ({len(items)}건)", ""]
    for it in items:
        kws = " ".join(f"#{k}" for k in it["keywords"])
        lines.append(f"## [{it['parent_category']} ▸ {it['sub_category']}] {it['title']}")
        lines.append(f"- ID: `{it['id']}` | 결과: {it['outcome']} | 키워드: {kws}")
        lines.append(it["content"])
        lines.append("")
    nl = chr(10)
    return {"ok": True, "project": project, "count": len(items), "items": items, "brief_markdown": nl.join(lines).strip()}
