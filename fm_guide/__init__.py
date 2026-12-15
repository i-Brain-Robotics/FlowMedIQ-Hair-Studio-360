"""Same-origin interface for the signed-in FlowMedIQ workspace."""
import hashlib
import http.client
import json
import os
import re
from pathlib import Path
from urllib.parse import urlsplit

from flask import Blueprint, abort, g, jsonify, request, send_from_directory, session
from markupsafe import escape
from .catalog import HOST, inventory

HERE = Path(__file__).resolve().parent
PREFIX = '/fm-guide/v1'
EXCLUDED = re.compile(r'/(?:api|auth|login|logout|demo|admin|settings|billing|plans|register|public|'
                      r'patient|share|shared|subscribe|set-password|pricing|embed|print|download)(?:[-/_.]|$)', re.I)


def session_token():
    # Existing first-party SSO stores. A browser-supplied bearer is never forwarded.
    if session.get('suite_token_handle') or session.get('suite_token_envelope'):
        from sso_token_store import get_suite_token
        return get_suite_token()
    return (getattr(g,'token',None) or session.get('sso_token') or session.get('token') or
            (session.get('user') or {}).get('token'))


def relay(admin, scope, route, headers, data=None):
    host=urlsplit(admin)
    if host.scheme!='https' or not host.hostname or host.username or host.password:
        raise ValueError('Invalid Admin address')
    conn=http.client.HTTPSConnection(host.hostname,host.port,timeout=18)
    try:
        body=json.dumps(data,ensure_ascii=False).encode() if data is not None else None
        conn.request('POST' if body else 'GET','/api/flowmediq-guide/'+scope+'/'+route,body=body,
                     headers={'Content-Type':'application/json',**headers})
        res=conn.getresponse()
        raw=res.read(96000)
        if res.status not in (200,202,400,401,402,403,409,413,429) or 'application/json' not in res.getheader('Content-Type',''):
            raise ValueError('Guide unavailable')
        result=json.loads(raw)
        if not isinstance(result,dict):
            raise ValueError('Invalid response')
        return result,res.status
    finally:
        conn.close()


def ranked(index, prompt):
    words=set(re.findall(r'\w{3,}',prompt.lower()))
    lines=[f'{section} / {name}'[:110] for section, names in index['sections'].items() for name in names]
    return sorted(lines,key=lambda line:-len(words.intersection(re.findall(r'\w+',line.lower()))))[:160]


def install(app, default, catalog, *, dental_grant=None, admin=None):
    if os.getenv('FLOWMEDIQ_GUIDE_DISABLED')=='1':
        return
    admin=admin or os.getenv('ADMIN_URL','https://admin.flowgeniq.io')
    bp=Blueprint('fm_guide',__name__,url_prefix=PREFIX)
    build=hashlib.sha256((HERE/'guide.js').read_bytes()+(HERE/'guide.css').read_bytes()).hexdigest()[:12]

    def credentials():
        if dental_grant:
            grant=dental_grant()
            return {'X-Guide-Grant':grant} if grant else None
        token=session_token()
        return {'Authorization':'Bearer '+token} if token else None

    @bp.get('/asset/<name>')
    def asset(name):
        if name not in ('guide.js','guide.css'):
            abort(404)
        return send_from_directory(HERE,name,conditional=True)

    @bp.after_request
    def privacy(response):
        if request.endpoint!='fm_guide.asset':
            if 'no-store' not in response.headers.get('Cache-Control',''):
                response.headers['Cache-Control']='private, no-store'
            response.headers['X-Content-Type-Options']='nosniff'
        return response

    @bp.route('/<scope>/<path:route>',methods=['GET','POST'])
    def guide(scope,route):
        if scope not in catalog or not re.fullmatch('[a-z0-9-]+',scope):
            abort(404)
        if request.headers.get('X-FM-Guide')!='1' or request.headers.get('Sec-Fetch-Site') not in (None,'same-origin'):
            abort(403)
        if request.method=='POST' and (not request.is_json or (request.content_length or 0)>54000):
            abort(400)
        headers=credentials()
        if not headers:
            return jsonify(error='Reopen this app from your Suite dashboard.'),401
        try:
            if route=='index' and request.method=='GET':
                labels=tuple(row['label'] for row in catalog[scope])
                return jsonify(inventory(scope,labels))
            if route=='jobs' and request.method=='POST':
                data=request.get_json(silent=True)
                if not isinstance(data,dict) or not isinstance(data.get('prompt'),str):
                    abort(400)
                index=inventory(scope,tuple(row['label'] for row in catalog[scope]))
                if data.get('revision')!=index['revision']:
                    return jsonify(error='A new version is available. Refresh this app before continuing.'),409
                body={k:data.get(k) for k in ('id','mode','max_credits','prompt','controls','history','revision')}
                body['features']=ranked(index,body['prompt'])
                return relay(admin,scope,route,headers,body)
            if request.method=='GET' and (route=='prices' or re.fullmatch(r'jobs/[a-f0-9-]{36}',route)):
                return relay(admin,scope,route,headers)
            abort(404)
        except (http.client.HTTPException,OSError,ValueError):
            return jsonify(error='The assistant is unavailable. Check your balance before retrying a pending request.'),503

    app.register_blueprint(bp)

    @app.after_request
    def mount(response):
        # No work or Admin requests on API, file, shared link, patient or demo paths.
        if (request.method!='GET' or response.status_code!=200 or response.mimetype!='text/html'
                or response.is_streamed or response.direct_passthrough or response.headers.get('Content-Encoding')
                or 'attachment' in response.headers.get('Content-Disposition','') or EXCLUDED.search(request.path)
                or request.blueprint in ('report_links','suite_demos') or not request.endpoint):
            return response
        if default==HOST and request.endpoint not in ('dashboard','surgery.workspace','consult.workspace'):
            return response
        if dental_grant and (request.endpoint!='home' or getattr(g,'sample_path',None)):
            return response
        try:
            if not credentials():
                return response
            scope=g.project['slug'] if request.endpoint=='surgery.workspace' else default
            if scope not in catalog:
                return response
            page=response.get_data()
            end=page.lower().rfind(b'</body>')
            if end<0 or b'data-fm-guide=' in page:
                return response
            csrf=escape(getattr(g,'csrf','')) if scope=='flowmediq-facial-plastic-surgery-360' else ''
            tag=(f'<script defer data-fm-guide="{escape(scope)}" data-build="{build}" data-csrf="{csrf}" '
                 f'src="{PREFIX}/asset/guide.js?v={build}"></script>').encode()
            response.set_data(page[:end]+tag+page[end:])
            response.headers.pop('ETag',None)
            if 'no-store' not in response.headers.get('Cache-Control',''):
                response.headers['Cache-Control']='private, no-store'
            if dental_grant:
                response.headers['Permissions-Policy']='camera=(), microphone=(self), geolocation=()'
        except Exception:
            app.logger.warning('Guide is unavailable for this workspace')
        return response
