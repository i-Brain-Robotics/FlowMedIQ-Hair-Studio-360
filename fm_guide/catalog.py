"""Build a local feature index from shipped application code, never rendered user data."""
import hashlib
import html
import json
import os
import re
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOST = 'flowmediq-ai-suite'
EXCLUDE = re.compile(r'(?i)(?:^|[/_.-])(?:admin|login|register|demo_start|demo_vision|demo_clinical|demo_surgery|'
                     r'patient|vendor|third_party|lib|node_modules|uploads?|private|sample|shared?|auth|password|'
                     r'pricing_config|min|dist|licenses?|tests?|assistant|byoi_settings|secrets?)(?:$|[/_.-])')
TEXT = re.compile(r'<(h[1-5]|legend|label|option|button|summary|a|nav|title|th)\b[^>]*>(.{1,480}?)</\1\s*>', re.I|re.S)
ATTR = re.compile(r'''(?:aria-label|data-guide-label|title)\s*=\s*["']([^"'<>]{2,80})["']''', re.I)
HELPER = re.compile(r'''\b(?:action|act|button|btn|tab|tool|step|sel|num|field|input|check)\(\s*['"][\w-]+['"]\s*,\s*['"]([^'"\n]{2,80})['"]''')
PROPERTY = re.compile(r"""\b(?:title|label|caption|textContent|innerText)\s*[:=]\s*['"]([^'"\n<>]{2,76})['"]""")
DYNAMIC = re.compile(r'{{.*?}}|{%.*?%}|\$\{.*?\}|<!--.*?-->', re.S)
SECRET = re.compile(r'\b(?:secret|api key|token|pass(?:word|code)|log ?in|sign ?in|sign ?out|log ?out|webhook|'
                    r'username|invitation code|pin|csrf|billing portal|checkout)\b', re.I)


def clean(label):
    label = ' '.join(html.unescape(re.sub(r'<[^>]*>', ' ', label)).split())
    if any(x in label for x in ("'+", "+'", "'.", "':'", "','", "[", "]", '"')) or re.search(r"\w\(", label):
        return
    label = re.sub(r'^[^\w]+|[^\w)%.]+$', '', label)
    if (2 <= len(label) <= 82 and re.search('[a-zA-Z]', label) and
            not re.search(r'''[<>{}@=;\\]|https?://|\d{7}|[\w-]{36}|\+\s*[\w.]+\s*\+''', label)
            and not SECRET.search(label)):
        return label


def shipped(root, scope):
    # Explicit source directories only. Never crawl the working directory, data or media.
    if scope != HOST and scope.startswith('flowmediq-') and (root / 'plastic_surgery/projects').exists():
        yield root / 'templates/plastic_surgery.html'
        yield root / 'plastic_surgery/assets/studio.js'
        yield root / 'plastic_surgery/projects' / scope / 'procedure.json'
        return
    if (root / 'product.json').is_file():
        yield root / 'product.json'
    for folder in ('templates', 'facial360/templates', 'app/templates', 'src/templates',
                   'static', 'app/static', 'facial360/static', 'src/static'):
        base = root / folder
        if not base.is_dir() or base.is_symlink():
            continue
        for path in sorted(base.rglob('*.html' if 'templates' in folder else '*.js')):
            name = path.relative_to(base).as_posix()
            if EXCLUDE.search(name) or (scope == HOST and name == 'plastic_surgery.html'):
                continue
            if not path.is_symlink() and path.stat().st_size <= 1_000_000:
                yield path


def scan(root, scope, actions=()):
    digest = hashlib.sha256(scope.encode())
    sections = {}
    seen = set()

    def add(section, value):
        label = clean(value)
        if label and label.casefold() not in seen:
            sections.setdefault(section, []).append(label)
            seen.add(label.casefold())

    for title in actions:
        add('Tools', title)
        digest.update(title.encode())
    declared = root / 'guide_features.json'
    if declared.is_file():
        # Optional help for custom controls, conditional behavior and nonvisual workflows.
        data = declared.read_bytes()
        digest.update(data)
        for entry in json.loads(data).get(scope, []):
            add('Workflow', entry)
    for path in shipped(root, scope):
        source = path.read_text('utf-8', errors='replace')
        digest.update(source.encode())
        if path.suffix == '.json':
            product = json.loads(source)
            for key in ('name', 'category', 'description', 'procedure'):
                add('Overview', product.get(key, ''))
            for key in ('goals', 'areas', 'measures', 'views'):
                for text in product.get(key, []):
                    add(key.capitalize(), text)
            continue
        section = path.stem.replace('-', ' ').replace('_', ' ').title()
        if section in ('Index', 'Base', 'App', 'Script'):
            section = 'Workspace'
        helpers = HELPER.findall(source) + PROPERTY.findall(source)
        source = DYNAMIC.sub(' ', source)
        for tag, label in TEXT.findall(source):
            if tag.lower() == 'label':
                label = re.split('<(?:select|input|textarea)', label, maxsplit=1, flags=re.I)[0]
            add(section, label)
        for label in ATTR.findall(source) + helpers:
            add(section, label)
    version = os.environ.get('RENDER_GIT_COMMIT') or os.environ.get('GITHUB_SHA') or ''
    return {'scope': scope, 'revision': version if re.fullmatch('[0-9a-f]{7,64}',version) else digest.hexdigest(),
            'fingerprint': digest.hexdigest()[:16], 'sections': sections}


@lru_cache(maxsize=16)
def inventory(scope, actions):
    # A worker starts on a single immutable deployment. Build lazily once per app per process.
    return scan(ROOT, scope, actions)
