import os

META = {
    'name': 'backup_audit',
    'description': 'bridge/logs 내 .log 파일 크기(KB)와 C:\AI-agent 내 .bak 백업 파일 개수·용량(KB)을 집계합니다.',
    'params': {}
}

def run(params):
    log_files = {}
    backup_files = {'count': 0, 'total_size_kb': 0.0}
    for root, _, files in os.walk(r'C:\AI-agent\bridge\logs'):
        for file in files:
            if file.endswith('.log'):
                fp = os.path.join(root, file)
                log_files[file] = round(os.path.getsize(fp) / 1024, 1)
    for root, _, files in os.walk(r'C:\AI-agent'):
        for file in files:
            if file.endswith('.bak'):
                fp = os.path.join(root, file)
                backup_files['count'] += 1
                backup_files['total_size_kb'] = round(backup_files['total_size_kb'] + os.path.getsize(fp) / 1024, 1)
    return {'log_files': log_files, 'backup_files': backup_files}
