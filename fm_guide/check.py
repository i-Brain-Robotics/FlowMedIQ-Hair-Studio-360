"""CI entry point. Build the same index as the app without Flask or any credentials."""
import ast
import json
import os
from pathlib import Path
from catalog import ROOT, scan


def catalogs():
    product = ROOT / 'product.json'
    if product.exists():
        return {json.loads(product.read_text())['slug']: []}
    module = ROOT / 'flowmediq_billing.py'
    if module.is_file():
        for node in ast.parse(module.read_text()).body:
            if isinstance(node, ast.Assign) and getattr(node.targets[0],'id','')=='CATALOG':
                return ast.literal_eval(node.value)
    if (ROOT/'multiview_assistant.py').exists() or (ROOT/'templates/multiview.html').exists():
        return {'fuesion-ai-hair-studio': []}
    raise ValueError('Missing app scope')


if __name__ == '__main__':
    for slug, items in catalogs().items():
        index = scan(ROOT,slug,tuple(a['label'] for a in items))
        count=sum(map(len,index['sections'].values()))
        if not count or (os.getenv('GITHUB_SHA') and index['revision']!=os.environ['GITHUB_SHA']):
            raise SystemExit('Missing or stale feature index for '+slug)
        print(slug, index['revision'], index['fingerprint'], count,'interface labels')
        destination=os.getenv('RUNNER_TEMP')
        if destination and os.getenv('GITHUB_ACTIONS')=='true':
            (Path(destination)/('guide-'+slug+'.json')).write_text(json.dumps(index))
