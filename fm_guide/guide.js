/* The model sees a map of controls matching this build, never a page screenshot or field values. */
(() => {
  'use strict';
  const script = document.currentScript, scope = script.dataset.fmGuide;
  if (window !== window.top || !scope || document.querySelector('fm-guide')) return;
  const host = document.createElement('fm-guide');
  const ui = host.attachShadow({mode:'open'});
  const root = '/fm-guide/v1/';
  const api = root + scope + '/';
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };
  const $ = s => ui.querySelector(s);
  ui.innerHTML = `
    <button id="launch" hidden aria-expanded="false" aria-controls="panel" title="Open FlowMedIQ assistant">
      <svg width="21" height="21" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5 18H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H11l-6 4zM7 11h.1M12 11h.1M17 11h.1"/></svg> Ask FlowMedIQ
    </button>
    <section hidden id="panel" role="dialog" aria-labelledby="title">
      <header><div><strong id="title">FlowMedIQ Assistant</strong><small id="app"></small></div>
        <button id="clear" title="Clear conversation">Clear</button><button id="close" aria-label="Close and stop">×</button></header>
      <nav aria-label="Mode"><button id="help" aria-pressed="true">Ask &amp; navigate</button><button id="operate" aria-pressed="false">Operator</button></nav>
      <div id="feed" role="log" aria-live="polite"></div>
      <div id="review" hidden><strong>Review this step</strong><div id="detail"></div>
        <div class="row"><button id="allow">Approve once</button><button id="decline">Cancel</button></div></div>
      <div class="body">
        <div class="row"><span id="status" role="status"></span><button id="stop" hidden>Stop</button></div>
        <form><textarea aria-label="Instruction" rows="2" maxlength="1200" placeholder="How do I…?" required></textarea>
        <div class="row"><button type="button" id="voice" title="Dictate your instruction" aria-label="Voice input" aria-pressed="false">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0014 0v-2m-7 9v4m-4 0h8"/></svg>
        </button><span id="budget" hidden><select aria-label="Maximum steps"><option value="3">3 steps</option><option value="6" selected>6 steps</option><option value="12">12 steps</option></select></span>
        <button id="go" disabled>Ask</button></div></form>
        <div id="price"></div><small id="privacy">Use de-identified instructions. Your browser may process speech online. Review the transcript before sending.</small>
      </div>
    </section>`;
  const css = el('link');
  css.rel = 'stylesheet';
  css.href = root+'asset/guide.css?v='+encodeURIComponent(script.dataset.build);
  function dock() {
    if(!$('#panel').hidden) return;
    host.removeAttribute('data-lift');
    const box=$('#launch').getBoundingClientRect();
    const blocked=[...document.querySelectorAll('button,a,[role=button]')].some(node=>{
      if(node===host || !node.getClientRects().length) return false;
      const r=node.getBoundingClientRect();
      if(r.right<=box.left || r.bottom<=box.top || r.top>=box.bottom) return false;
      for(let parent=node;parent && parent!==document.body;parent=parent.parentElement)
        if(getComputedStyle(parent).position==='fixed') return true;
      return false;
    });
    if(blocked) host.setAttribute('data-lift','');
  }
  css.onload = () => { $('#launch').hidden = false; requestAnimationFrame(dock); };
  window.addEventListener('resize',dock);
  ui.prepend(css);
  document.body.append(host);
  const input=$('textarea'), feed=$('#feed'), status=$('#status'), panel=$('#panel');
  const launch=$('#launch'), voice=$('#voice'), go=$('#go'), steps=$('select');
  let index, known, prices, busy=false, operator=false, spoken=false, epoch=0, dictation, review;
  let conversation=[], history=[], spent=0, sessionCost=0;
  const credits = n => n+' credit'+(n===1?'':'s');
  const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
  const normalize = s => String(s||'').replace(/\s+/g,' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})%.]+$/gu,'').toLowerCase();
  function say(text,cls='reply') {
    const node=el('div',cls,text);
    feed.append(node);
    feed.scrollTop=feed.scrollHeight;
    return node;
  }
  function starter() {
    say(operator?'Describe the result you want. I’ll work through the available controls and pause for sensitive steps. Each step and final check uses credits.':'Ask how a feature works or where to find it. I can highlight the control on your screen.');
  }
  async function request(path, body) {
    const headers={'X-FM-Guide':'1','X-Dental-Request':'1'};
    if(script.dataset.csrf) headers['X-CSRF-Token']=script.dataset.csrf;
    if(body) headers['Content-Type']='application/json';
    const res=await fetch(api+path,{headers,method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
      credentials:'same-origin',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(23500)});
    const result=await res.json();
    if(!res.ok) throw new Error(result.error || 'Reopen the app from the Suite.');
    return result;
  }
  const mode = () => operator?'guide_operator':spoken?'guide_voice':'guide_text';
  function pricing() {
    const q=prices?.[mode()], count=operator?Number(steps.value):1, max=(q?.max||0)*count;
    $('#price').textContent=q ? (operator?'Up to '+credits(max)+' total · '+q.max+' per step. App actions may cost extra.':'Up to '+credits(max)+' for this answer.')+
      (q.remaining==null?'':' Balance '+q.remaining+'.') : prices?'This rate is unavailable.':'Checking current rates…';
    go.disabled=busy || !!dictation || !index || !q || (q.remaining!=null && q.remaining<q.max);
    go.textContent=operator?'Run operator':'Ask';
  }
  function setBusy(value) {
    busy=value;
    $('#stop').hidden=!value;
    for(const node of [input,voice,steps,$('#help'),$('#operate')]) node.disabled=value;
    pricing();
  }
  async function refresh(ticket) {
    try {
      const [cat,list]=await Promise.all([request('index'),request('prices')]);
      if(ticket!==epoch) return;
      index=cat;
      known=new Map(Object.values(index.sections).flat().map(name=>[normalize(name),name]));
      prices=list.prices;
      $('#app').textContent=list.app;
      $('#app').title='Build '+index.revision.slice(0,10);
      pricing();
    } catch(e) { if(ticket===epoch) status.textContent=e.message; }
  }
  function stop() {
    ++epoch;
    if(dictation) {dictation.abort();dictation=null;}
    voice.setAttribute('aria-pressed','false');
    if(review) review(false);
    if(busy) status.textContent='Stopped. A request already sent can still incur its displayed charge.';
    setBusy(false);
  }
  function close() {
    stop();
    panel.hidden=true;
    launch.hidden=false;
    launch.setAttribute('aria-expanded','false');
    dock();launch.focus();
  }
  launch.onclick=()=>{
    host.removeAttribute('data-lift');
    launch.hidden=true;
    panel.hidden=false;
    launch.setAttribute('aria-expanded','true');
    if(!feed.childElementCount) starter();
    prices=null;
    pricing();
    refresh(++epoch);
    input.focus();
  };
  $('#stop').onclick=stop;
  $('#close').onclick=close;
  $('#clear').onclick=()=>{
    stop(); feed.replaceChildren(); conversation=[]; history=[]; input.value=''; spoken=false;
    starter(); status.textContent=''; pricing(); refresh(epoch);
  };
  panel.addEventListener('keydown', e=>{
    e.stopPropagation();
    if(e.key==='Escape') close();
    else if(e.target===input && e.key==='Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if(!go.disabled) $('form').requestSubmit();
    }
  });
  steps.onchange=pricing;
  for(const name of ['help','operate']) $('#'+name).onclick=()=>{
    if(busy || operator===(name==='operate')) return;
    operator=!operator;
    $('#help').setAttribute('aria-pressed',String(!operator));
    $('#operate').setAttribute('aria-pressed',String(operator));
    $('#budget').hidden=!operator;
    input.placeholder=operator?'What should I do?':'How do I…?';
    starter(); pricing(); input.focus();
  };
  input.oninput=()=>{if(!input.value.trim()){spoken=false;pricing();}};
  voice.onclick=()=>{
    if(dictation){dictation.stop();return;}
    const Speech=window.SpeechRecognition || window.webkitSpeechRecognition;
    if(!Speech){status.textContent='Browser voice input is unavailable. Use keyboard dictation or type below.';return;}
    const rec=new Speech(), before=input.value;
    dictation=rec;
    rec.lang=navigator.language;
    rec.maxAlternatives=1;
    rec.onresult=e=>{
      if(dictation!==rec) return;
      input.value=(before+' '+e.results[0][0].transcript).trim().slice(0,1200);
      spoken=true; status.textContent='Review your instruction before sending.'; input.focus();
    };
    rec.onerror=()=>{if(dictation===rec) status.textContent='Voice input stopped. Check microphone access or type your request.';};
    rec.onend=()=>{if(dictation===rec){dictation=null; voice.setAttribute('aria-pressed','false');pricing();}};
    voice.setAttribute('aria-pressed','true');
    status.textContent='Listening… Tap the microphone again to finish.';
    pricing();
    try {rec.start();} catch {rec.onerror();rec.onend();}
  };

  // Exact source matches prevent record names, free text and runtime data from becoming labels.
  const excluded=/\b(password|passcode|pin|account|user ?name|billing|buy|subscribe|checkout|payment|login|logout|sign out|credit card|secret|key|token|patient name|dob|mrn|email|phone|address|consent|permission|attest|i agree|approve|prescribe|diagnose|sign off)\b/i;
  const risky=/\b(new|clear|reset|discard|remove|change|delete|edit|generate|create|save|apply|add|start|upload|share|send|copy|email|pdf|print|submit|export|download|import|record|analy[sz]e|simulate|confirm|book|run|purchase|publish|push|revoke)\b/i;
  const modal = () => document.querySelector('dialog[open], [aria-modal="true"]:not([hidden]):not([aria-hidden="true"])');
  const direct = n=>n ? Array.from(n.childNodes).filter(x=>x.nodeType===3).map(x=>x.textContent).join(' ').trim() : '';
  function describe(n) {
    if(!n.isConnected || n.matches(':disabled,[disabled],[readonly],[aria-disabled=true]') ||
       n.closest('[hidden],[inert],[aria-hidden=true],[data-private],[data-no-assistant],form[autocomplete=off]')) return;
    const card=n.closest('.app-card:not(.no-access)'), cardLink=scope==='flowmediq-ai-suite' && card &&
       n.matches('a.btn-launch') && /^\/launch\/[a-z0-9-]{2,80}$/.test(n.getAttribute('href')||'');
    const group=n.closest('.app-group'), trigger=group?.querySelector('.app-group-toggle');
    if((!n.getClientRects().length || getComputedStyle(n).visibility!=='visible' || getComputedStyle(n).opacity==='0') &&
       !(cardLink && trigger && group.classList.contains('is-collapsed'))) return;
    if(n.matches('input') && !['text','search','number','checkbox','radio','range','date','file'].includes(n.type)) return;
    if(n.closest('#flow-assistant-root,#helpDialog,[data-guide-ignore]')) return;
    if(n.closest('form')?.querySelector('input[type=password]')) return;
    if(n.matches('a') && (!n.href || n.origin!==location.origin || !/^https?:$/.test(n.protocol))) return;
    const labels=[n.getAttribute('data-guide-label'),n.getAttribute('aria-label'),direct(n.labels?.[0]),
      direct(n),n.title,n.matches('select,input,textarea')?'':n.textContent];
    let label=labels.map(s=>known.get(normalize(s))).find(Boolean);
    if(cardLink) label='Open '+card.dataset.slug.replace(/^(?:flowmediq|fuesion)-/,'').replace(/-/g,' ').slice(0,74);
    if(!label || excluded.test(label+' '+[n.name,n.id,n.autocomplete].join(' ').replace(/[_-]/g,' '))) return;
    const type=cardLink?'open':n.matches('h1,h2,h3,h4,[role=heading]')?'jump':
      n.type==='file'?'file':n.matches('select')?'select':n.matches('input[type=checkbox],input[type=radio]')?'check':
      n.matches('textarea,input')?'input':'button';
    const options=type==='select'?[...n.options].filter(o=>!o.disabled).map(o=>known.get(normalize(o.label)))
      .filter(x=>x && x.length<=76).slice(0,16):[];
    const state=type==='check'?(n.checked?'checked':'unchecked'):type==='input'?(n.value?'filled':'empty'):
      n.matches('[aria-selected=true],[aria-pressed=true],[aria-expanded=true],.active')?'active':'ready';
    const spec={type,label,state,options};
    // Keep the complete node reference and its identity locally. Never serialize URLs, IDs or values.
    const stamp=JSON.stringify([spec,n.getAttribute('href'),n.type,n.name,n.id,n.getAttribute('onclick'),
      n.getAttribute('data-id'),n.matches('input,textarea,select')?n.value:null]);
    return {n,spec,stamp,trigger};
  }
  function snapshot(prompt) {
    const dialog=modal(), container=dialog?.getClientRects().length?dialog:document;
    const nodes=[...container.querySelectorAll('button,a[href],summary,[role=tab],[role=button],input,textarea,select,h1,h2,h3,h4,[role=heading]')];
    const matches=nodes.map(describe).filter(Boolean);
    const words=normalize(prompt).split(' ').filter(s=>s.length>=3);
    const score=x=>words.filter(word=>normalize(x.spec.label).includes(word)).length*5+(x.spec.type!=='jump'?1:0);
    return matches.sort((a,b)=>score(b)-score(a)).slice(0,72);
  }
  function check(ref) {
    const next=describe(ref.n), dialog=modal();
    if(!next || next.stamp!==ref.stamp || (dialog?.getClientRects().length && !dialog.contains(ref.n)))
      throw new Error('This control changed. Review the page before continuing.');
  }
  async function reveal(ref) {
    check(ref);
    if(ref.spec.type==='open' && ref.trigger?.getAttribute('aria-expanded')==='false') {
      ref.trigger.click(); await sleep(300);
    }
    check(ref);
    ref.n.scrollIntoView({block:'center',behavior:'smooth'});
    if(ref.n.animate) ref.n.animate([{outline:'4px solid #05ac97',outlineOffset:'6px'},{outline:'3px solid #2265bb',outlineOffset:'3px'}],
      {duration:750,iterations:5,direction:'alternate'});
  }
  function confirmStep(detail) {
    return new Promise(resolve=>{
      $('#review').hidden=false; $('#detail').textContent=detail;
      review=answer=>{$('#review').hidden=true;review=null;resolve(answer);};
      $('#allow').focus();
    });
  }
  $('#allow').onclick=e=>{if(e.isTrusted && review) review(true);};
  $('#decline').onclick=()=>review?.(false);
  function guard(ticket) {
    if(epoch!==ticket || document.hidden || Date.now()>deadline) throw new Error('Run paused. Check the page before continuing.');
  }
  function showTarget(ref) {
    const node=say('', 'target'), button=el('button',null,'Show me · '+ref.spec.label);
    node.append(button); feed.scrollTop=feed.scrollHeight;
    button.onclick=async()=>{
      try { await reveal(ref); if(innerWidth<700) close(); }
      catch(e){status.textContent=e.message;}
    };
  }
  async function execute(ref,step,prompt,ticket) {
    const {n,spec}=ref;
    check(ref);
    if(spec.type==='file' || step.kind==='highlight' || spec.type==='jump'){
      showTarget(ref); await reveal(ref); return false;
    }
    const click=step.kind==='click' && ['open','button','check'].includes(spec.type);
    const fill=step.kind==='fill' && spec.type==='input' && typeof step.value==='string' && prompt.includes(step.value);
    const choice=step.kind==='choose' && spec.type==='select' && spec.options.includes(step.value);
    if(!click && !fill && !choice) throw new Error('Complete this control manually. I can continue after you review it.');
    const label=spec.label;
    const safe=click && !risky.test(label) && !n.form && !n.closest('form') &&
      (n.matches('summary,[role=tab],button[aria-controls][aria-expanded]') ||
       (n.matches('a') && n.hash && n.pathname===location.pathname && n.search===location.search));
    await reveal(ref);
    if(!safe){
      const reason=click?'Activate “'+label+'”': 'Set “'+label+'” to “'+step.value+'”';
      if(!await confirmStep(reason+'. Review the highlighted control. Normal app charges and any changes to records still apply.')) return false;
    }
    guard(ticket); check(ref);
    if(click) {
      if(n.matches('a') && n.origin!==location.origin) throw new Error('External navigation is unavailable.');
      n.click();
    } else {
      if(choice){
        const options=[...n.options].filter(o=>!o.disabled && normalize(o.label)===normalize(step.value));
        if(options.length!==1) throw new Error('Select this option manually.');
        n.selectedIndex=options[0].index;
      } else {
        if(!step.value || step.value.length>200 || (n.maxLength>0 && step.value.length>n.maxLength)) throw new Error('Check the field length.');
        const previous=n.value;
        n.value=step.value;
        if(n.value!==step.value || !n.validity.valid){n.value=previous;throw new Error('This field did not accept the requested value.');}
      }
      n.dispatchEvent(new Event('input',{bubbles:true}));
      n.dispatchEvent(new Event('change',{bubbles:true}));
    }
    history.push(step.kind+' · '+label);
    say(history.at(-1),'trace');
    if(spec.type==='open' || (n.matches('a') && !n.hash)) {
      status.textContent='Continue in the opened workspace.'; return false;
    }
    return true;
  }
  let deadline=0;
  async function run(prompt,ticket) {
    const selected=mode(), q=prices[selected], limit=operator?Number(steps.value):1;
    const used=new Set();
    spent=0;history=[];deadline=Date.now()+240000;
    for(let i=0;i<limit;i++){
      guard(ticket);
      const refs=snapshot(prompt);
      const controls=refs.map(ref=>ref.spec);
      const path=location.href;
      const key=crypto.randomUUID();
      status.textContent=operator?'Checking step '+(i+1)+' of '+limit+'…':'Checking this version…';
      let job=await request('jobs',{id:key,mode:selected,revision:index.revision,max_credits:q.max,
        prompt,controls,history:operator?history.slice(-10):conversation.slice(-6)});
      while(['queued','running'].includes(job.state)){
        guard(ticket);
        await sleep(950);guard(ticket);
        job=await request('jobs/'+key);
      }
      guard(ticket);
      if(job.state!=='done' || !job.result) throw new Error(job.message||'No result is available. Check your credit history.');
      spent+=job.credits;
      sessionCost+=job.credits;
      for(const rate of Object.values(prices)) if(rate?.remaining!=null) rate.remaining-=job.credits;
      const step=job.result;
      if(path!==location.href) throw new Error('The page changed. Review it before continuing.');
      if(step.message) say(step.message);
      status.textContent=credits(spent)+' used · '+credits(sessionCost)+' this session';
      if(!operator) conversation.push('User: '+prompt.slice(0,200),'Assistant: '+step.message.slice(0,200));
      if(step.kind==='answer') return;
      const ref=refs[step.index];
      if(!ref) throw new Error('I could not match that control on the current screen.');
      if(!operator || step.kind==='highlight'){showTarget(ref);return;}
      if(used.has(ref.stamp)) throw new Error('That step was already attempted. Check the result before repeating it.');
      used.add(ref.stamp);
      if(!await execute(ref,step,prompt,ticket)) return;
      await sleep(650);
      guard(ticket);
      if(q.remaining!=null && q.remaining<q.max) {say('Your remaining balance is below the next step’s maximum.');return;}
    }
    say('Step limit reached. Review the last action on the page.');
  }
  $('form').onsubmit=async e=>{
    e.preventDefault();
    const prompt=input.value.trim().replace(/\s+/g,' ');
    if(busy || go.disabled || !prompt) return;
    const ticket=++epoch;
    say(prompt,'user'); input.value=''; setBusy(true);
    try { await run(prompt,ticket); }
    catch(err) {
      if(ticket===epoch) say(err.message+' Check usage before retrying an interrupted request.','error');
    } finally {
      if(ticket===epoch){
        spoken=false; setBusy(false);
        status.textContent=credits(spent)+' used · '+credits(sessionCost)+' this session';
        refresh(ticket); input.focus();
      }
    }
  };
  document.addEventListener('visibilitychange',()=>{if(document.hidden && (busy||dictation)) stop();});
  window.addEventListener('pagehide',stop);
})();
