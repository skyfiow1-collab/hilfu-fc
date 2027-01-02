// HILFU FC v8.22 - 분기 드래프트
// 개인 보드에서는 각자 hilfuStates/{내 UID}의 draft를 혼자 쓰고,
// 공식 보드에서는 감독과 승인된 코치가 hilfuDrafts/official 한 문서를 함께 씁니다. 둘은 버튼을 눌렀을 때만 오갑니다.
// 보드 state에는 절대 넣지 않습니다. state는 공식 보드로 복사되어 누구나 읽을 수 있기 때문입니다.
(() => {
  'use strict';
  const APP=window.HILFU_APP,{ROLE_OPTIONS,esc,normalizeRole,cleanRoles,nameKey}=APP;
  const $=id=>document.getElementById(id);
  const storeKey=(uid,scope)=>'hilfu-fc-draft-v1-'+(scope==='team'?'team-':'')+uid;
  const GROUPS={GK:['GK'],DF:['CB','LB','RB'],MF:['CDM','CM','CAM','LM','RM'],FW:['CF','LW','RW']};
  const GROUP_LABEL={GK:'GK',DF:'수비',MF:'미드',FW:'공격'};
  const POSITION_ORDER=['CB','LB','RB','CDM','CM','CAM','LM','RM','LW','RW','CF','GK',''];
  const PICK_LABEL={us:'우리 팀',them:'상대 팀'};
  const TOMBSTONE_MS=400*24*60*60*1000;

  let uid=null,scope='personal',notice='',draft=empty(),cloudState='idle',editingId=null,pendingImport=null,drag=null,lastPickCount={us:0,them:0};
  const view={status:'all',group:'all',sort:'priority',search:''};

  function empty(){return {title:'',titleAt:0,entries:[]};}
  // 후보마다 수정 시각을 정보(t)·순위(ot)·지명(pt)으로 나눠 두고 각각 최신 쪽을 채택합니다.
  // 한 코치가 순위를 옮기는 동안 다른 코치가 같은 선수를 지명해도 둘 다 남습니다.
  const stamp=e=>Math.max(e.t,e.ot||0,e.pt||0);
  function cleanEntry(e){
    if(!e||typeof e.id!=='string')return null;
    const t=Number(e.t)||0;
    if(e.deleted)return {id:e.id,t,deleted:true};
    if(typeof e.name!=='string'||!e.name.trim())return null;
    const pick=e.pick==='us'||e.pick==='them'?e.pick:'';
    return {id:e.id,t,ot:Number(e.ot)||t,pt:Number(e.pt)||t,name:e.name.trim().slice(0,20),roles:cleanRoles(e.roles),gk:Boolean(e.gk),
      memo:String(e.memo||'').slice(0,200),birth:/^\d{2}$/.test(e.birth)?e.birth:'',
      ord:Number.isFinite(e.ord)?e.ord:0,pick,pickedAt:pick?Number(e.pickedAt)||0:0};
  }
  function combine(a,b){
    if(a.deleted||b.deleted)return stamp(b)>stamp(a)?b:a;
    const info=b.t>a.t?b:a,rank=b.ot>a.ot?b:a,pick=b.pt>a.pt?b:a;
    return {...info,ot:rank.ot,pt:pick.pt,ord:rank.ord,pick:pick.pick,pickedAt:pick.pickedAt};
  }
  function clean(raw){
    const out=empty();if(!raw||typeof raw!=='object')return out;
    out.title=String(raw.title||'').slice(0,40);out.titleAt=Number(raw.titleAt)||0;
    out.entries=(Array.isArray(raw.entries)?raw.entries:[]).map(cleanEntry).filter(Boolean);
    return out;
  }
  function merge(a,b){
    const out=empty(),map=new Map();
    const newer=b.titleAt>a.titleAt?b:a;out.title=newer.title;out.titleAt=newer.titleAt;
    for(const e of [...a.entries,...b.entries]){const old=map.get(e.id);map.set(e.id,old?combine(old,e):e);}
    const cutoff=Date.now()-TOMBSTONE_MS;
    out.entries=[...map.values()].filter(e=>!e.deleted||e.t>cutoff).sort((x,y)=>x.id<y.id?-1:1);
    return out;
  }
  const same=(a,b)=>JSON.stringify(merge(a,empty()))===JSON.stringify(merge(b,empty()));
  const live=()=>draft.entries.filter(e=>!e.deleted).sort((a,b)=>a.ord-b.ord||(a.id<b.id?-1:1));
  const byId=id=>live().find(e=>e.id===id);
  const picked=side=>live().filter(e=>e.pick===side).sort((a,b)=>a.pickedAt-b.pickedAt);
  const newId=()=>'d'+Date.now().toString(36)+Math.random().toString(36).slice(2,7);

  const teamText=text=>scope==='team'?text:'';
  function persist(){
    if(!uid)return;
    try{localStorage.setItem(storeKey(uid,scope),JSON.stringify(draft));}catch(e){console.warn('드래프트 기기 저장 불가',e);}
  }
  function commit(){persist();render();window.HILFU_DRAFT_CLOUD?.changed();}
  // 다른 기기 시계가 빨라도 나중에 한 수정이 이기도록 이미 본 시각보다 항상 뒤로 찍습니다.
  function touch(e,changes){
    const at=Math.max(Date.now(),stamp(e)+1),keys=Object.keys(changes);
    Object.assign(e,changes);
    if(keys.includes('ord'))e.ot=at;
    if(keys.includes('pick'))e.pt=at;
    if(keys.some(k=>!['ord','pick','pickedAt'].includes(k)))e.t=at;
  }
  const tombstone=e=>({id:e.id,t:Math.max(Date.now(),stamp(e)+1),deleted:true});
  function moveTo(e,rank){
    const others=live().filter(x=>x.id!==e.id),i=Math.max(0,Math.min(others.length,rank-1));
    const before=others[i-1]?.ord,after=others[i]?.ord;
    let ord=before===undefined?(after===undefined?1:after-1):after===undefined?before+1:(before+after)/2;
    if(before!==undefined&&after!==undefined&&after-before<1e-6){
      others.forEach((x,n)=>touch(x,{ord:n<i?n+1:n+2}));ord=i+1;
    }
    touch(e,{ord});
  }

  // --- 명단 붙여넣기 ---
  // 밴드 투표 형식(이름+출생연도 2자리+(A/B))과 "이름 포지션 메모" 한 줄 형식을 모두 지원합니다.
  // 괄호 안 팀 표시는 분기마다 바뀌어 쓰지 않습니다. 캡처 인식에서 (A)가 (/)처럼 깨져도 이름은 읽습니다.
  const BAND=/^([가-힣]{2,5})\s*(\d{2})?\s*(?:[(（]([^)）]*)[)）]?\s*(.*))?$/;
  const NOT_NAME=/^(참석|불참|미참석|참가|미정|미투표|미응답|미참여|투표|표정|댓글|공유|인원|명단|확인|좋아요|더보기|투표중|참여|선수|이름)$/;
  function roleToken(token){const r=normalizeRole(token);return r==='GK'||ROLE_OPTIONS.includes(r)?r:'';}
  function parseList(text){
    const found=[],unknown=[];
    const lines=String(text||'').split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
    const bandCount=(String(text||'').match(/[가-힣]{2,5}\s*(?:\d{2})?\s*[(（]/g)||[]).length;
    const add=(name,extra={})=>found.push({name,birth:'',roles:[],gk:false,memo:'',...extra});
    const addBand=piece=>{
      const m=piece.match(BAND);if(!m||NOT_NAME.test(m[1]))return false;
      add(m[1],{birth:m[2]||''});if(m[4])unknown.push(m[4]);return true;
    };
    if(bandCount>=3){
      // 투표 화면은 줄 중간에서 이름이 끊길 수 있어 쉼표 기준으로 나누고, 제목·숫자 줄은 버립니다.
      // 이름으로 읽지 못한 조각 중 이름처럼 보이는 것만 확인 대상으로 알려 줍니다.
      for(const line of lines){
        const list=/[,，]/.test(line);
        for(const part of line.split(/[,，]/)){
          const piece=part.replace(/^[^가-힣A-Za-z0-9]+/,'').replace(/^[A-Za-z0-9]\s+(?=[가-힣])/,'').trim();
          // 쉼표도 괄호도 없는 낱말은 화면 제목일 수 있으므로 자동으로 넣지 않고 확인을 요청합니다.
          const bare=/^[가-힣]{2,5}$/.test(piece);
          if(!piece||NOT_NAME.test(piece))continue;
          if((bare&&!list)||(!addBand(piece)&&/[A-Za-z0-9가-힣]{2,}\s*[(（)）]/.test(piece)))unknown.push(piece);
        }
      }
      return {found,unknown};
    }
    for(const raw of lines){
      const line=raw.replace(/^\s*(?:\d{1,3}[.)]\s*|[-•·*]\s*)/,'');
      const pieces=line.split(/[,，]/).map(x=>x.trim()).filter(Boolean);
      if(pieces.length>1&&pieces.every(p=>!p.split(/[\s/]+/).some(roleToken))){for(const p of pieces)if(!addBand(p))unknown.push(p);continue;}
      const tokens=line.split(/[\s,，/]+/).filter(Boolean),head=tokens.shift();
      const m=head?.match(BAND);
      if(!head||NOT_NAME.test(head)||roleToken(head)){unknown.push(raw);continue;}
      const roles=[],rest=[];let gk=false;
      for(const token of tokens){const r=rest.length?'':roleToken(token);if(r==='GK')gk=true;else if(r)roles.push(r);else rest.push(token);}
      add((m?m[1]:head).slice(0,20),{birth:m?.[2]||'',roles:cleanRoles(roles),gk,memo:rest.join(' ')});
    }
    return {found,unknown};
  }
  function addCandidates(list){
    const existing=new Map(live().map(e=>[nameKey(e.name),e]));
    let ord=Math.max(0,...live().map(e=>e.ord)),added=0,updated=0;
    for(const p of list){
      const key=nameKey(p.name),old=existing.get(key);
      if(old){
        // 이미 있는 후보는 비어 있는 칸만 채웁니다. 순위와 지명은 바꾸지 않습니다.
        const fill={};
        if(!old.roles.length&&p.roles.length)fill.roles=[...p.roles];
        if(!old.gk&&p.gk)fill.gk=true;
        for(const k of ['birth','memo'])if(!old[k]&&p[k])fill[k]=p[k];
        if(Object.keys(fill).length){touch(old,fill);updated++;}
        continue;
      }
      const e=cleanEntry({...p,id:newId(),t:Date.now(),ord:++ord});
      if(!e)continue;
      draft.entries.push(e);existing.set(key,e);added++;
    }
    return {added,updated};
  }

  // --- 공식 명단 만들기: 이름·포지션·GK 여부만 넘기고 메모·순위·출생연도는 넘기지 않습니다. ---
  // --- 개인 ↔ 공동 복사: 받는 쪽의 지명과 거기에만 있는 후보는 그대로 둡니다. ---
  function copyInto(raw,source){
    const target=clean(raw),byName=new Map(target.entries.filter(e=>!e.deleted).map(e=>[nameKey(e.name),e]));
    const rest=target.entries.filter(e=>!e.deleted).sort((a,b)=>a.ord-b.ord),ordered=[];
    let added=0,updated=0;
    for(const from of source.entries.filter(e=>!e.deleted).sort((a,b)=>a.ord-b.ord)){
      const old=byName.get(nameKey(from.name));
      if(!old){
        const e=cleanEntry({id:newId(),t:Date.now(),name:from.name,roles:from.roles,gk:from.gk,memo:from.memo,birth:from.birth,ord:0});
        target.entries.push(e);ordered.push(e);added++;continue;
      }
      // 보내는 쪽이 비어 있는 칸으로 받는 쪽 내용을 지우지 않습니다.
      const info={};
      if(from.roles.length&&JSON.stringify(from.roles)!==JSON.stringify(old.roles))info.roles=[...from.roles];
      if(from.gk&&!old.gk)info.gk=true;
      for(const k of ['memo','birth'])if(from[k]&&from[k]!==old[k])info[k]=from[k];
      if(Object.keys(info).length){touch(old,info);updated++;}
      ordered.push(old);
    }
    ordered.push(...rest.filter(e=>!ordered.includes(e)));
    ordered.forEach((e,i)=>{if(e.ord!==i+1)touch(e,{ord:i+1});});
    if(source.title&&!target.title){target.title=source.title;target.titleAt=Math.max(Date.now(),target.titleAt+1);}
    return {draft:target,added,updated};
  }
  async function copyDraft(){
    const toTeam=scope==='personal',where=toTeam?'공동 드래프트':'내 개인 드래프트';
    if(!confirm(`후보 ${live().length}명의 포지션·메모·우선순위를 ${where}에 복사할까요?\n\n${where}의 우선순위는 지금 화면 순서로 바뀝니다. ${where}의 지명과 거기에만 있는 후보는 그대로 남고, 지금 화면의 지명은 복사되지 않습니다.`+(toTeam?'\n\n감독과 승인된 코치가 메모까지 볼 수 있게 됩니다.':'')))return;
    const button=$('draftCopyTeam');button.disabled=true;
    try{
      const r=await window.HILFU_DRAFT_CLOUD.copyTo(toTeam?'team':'personal',raw=>copyInto(raw,draft));
      say(`${where}에 복사했습니다 · 추가 ${r.added}명 · 정보 갱신 ${r.updated}명`);
    }catch(error){say('복사 실패: '+error.message);}
    finally{button.disabled=false;}
  }
  const isGuest=name=>/^게스트/.test(name);
  function planImport(state,picks){
    const byName=new Map(state.players.map(p=>[nameKey(p.name),p])),keys=new Set(picks.map(e=>nameKey(e.name)));
    return {
      add:picks.filter(e=>!byName.has(nameKey(e.name))),
      keep:picks.filter(e=>byName.has(nameKey(e.name))),
      others:state.players.filter(p=>!keys.has(nameKey(p.name)))
    };
  }
  function buildOfficialState(state,picks,removeIds){
    const next=JSON.parse(JSON.stringify(state)),remove=new Set(removeIds),plan=planImport(next,picks);
    for(const e of plan.keep){
      const p=next.players.find(x=>nameKey(x.name)===nameKey(e.name));
      if(!p.roles?.length&&e.roles.length)p.roles=[...e.roles];
      if(typeof p.gkEligible!=='boolean')p.gkEligible=e.gk;
    }
    next.players=next.players.filter(p=>!remove.has(p.id));
    for(const e of plan.add)next.players.push({id:'p'+newId().slice(1),name:e.name,roles:[...e.roles],memo:'',gkEligible:e.gk,active:false});
    for(const q of next.lineups)for(const slot of Object.keys(q))if(remove.has(q[slot]))delete q[slot];
    for(const t of next.tactics||[])for(const slot of Object.keys(t.ownPositions||{}))if(remove.has(t.ownPositions[slot]?.playerId))delete t.ownPositions[slot];
    return next;
  }

  // --- 화면 ---
  const inGroup=(e,g)=>g==='all'||(g==='GK'?e.gk:g==='none'?!e.roles.length&&!e.gk:e.roles.some(r=>GROUPS[g].includes(r)));
  const primary=e=>e.roles[0]||(e.gk?'GK':'');
  function rowMarkup(e,rank,no){
    const tag=e.pick?`<span class="draft-tag ${e.pick}">${e.pick==='us'?'우리':'상대'} ${no}번째</span>`:'';
    const btn=side=>`<button type="button" class="draft-pick ${side}" data-draft-pick="${side}" data-id="${esc(e.id)}" aria-pressed="${e.pick===side}" aria-label="${esc(e.name)} ${PICK_LABEL[side]} 지명">${side==='us'?'우리':'상대'}</button>`;
    // 한 번에 많이 보이도록 한 줄로 표시하고 넘치는 정보는 말줄임합니다. 전체 내용은 눌러서 봅니다.
    const roles=[...e.roles,...(e.gk?['GK']:[])].map((r,i)=>i?r:`<b>${r}</b>`).join('·');
    const info=[roles,e.birth?e.birth+'년생':'',esc(e.memo)].filter(Boolean).join(' · ');
    const movable=view.sort==='priority'&&!e.pick;
    return `<li class="draft-row ${e.pick?'picked-'+e.pick:''} ${movable?'movable':''}" data-row="${esc(e.id)}"><button type="button" class="draft-main" data-draft-edit="${esc(e.id)}"><i>${rank}</i><b class="draft-name">${esc(e.name)}</b>${tag}<small class="draft-sub">${info||'–'}</small></button><span class="draft-picks">${btn('us')}${btn('them')}</span></li>`;
  }
  // 드래프트 중 항상 보이는 요약: 지명 순서대로 이름과 주 포지션만 표시합니다.
  function renderBoard(){
    for(const side of ['us','them']){
      const list=picked(side),box=$(side==='us'?'draftBoardUs':'draftBoardThem');
      $(side==='us'?'draftBoardUsCount':'draftBoardThemCount').textContent=list.length;
      box.innerHTML=list.map(e=>`<li><b>${esc(e.name)}</b><small>${primary(e)||'–'}</small></li>`).join('')||'<li class="none">아직 없음</li>';
      if(list.length>lastPickCount[side])box.scrollTop=box.scrollHeight;
      lastPickCount[side]=list.length;
    }
  }
  function render(){
    if(drag){drag.stale=true;return;} // 누르고 있는 동안 다른 기기 변경이 와도 목록을 다시 그리지 않습니다.
    const blocked=scope==='blocked';
    $('draftSignedOut').hidden=Boolean(uid);$('draftBody').hidden=!uid||blocked;$('draftNotice').textContent=notice;
    refreshOfficialButton();
    if(!uid||blocked)return;
    const all=live(),ranks=new Map(all.map((e,i)=>[e.id,i+1])),numbers=new Map();
    for(const side of ['us','them'])picked(side).forEach((e,i)=>numbers.set(e.id,i+1));
    renderBoard();
    if(document.activeElement!==$('draftTitle'))$('draftTitle').value=draft.title;
    const count={all:all.length,open:all.filter(e=>!e.pick).length,us:picked('us').length,them:picked('them').length};
    document.querySelectorAll('[data-draft-status]').forEach(b=>{b.setAttribute('aria-pressed',String(b.dataset.draftStatus===view.status));b.querySelector('b').textContent=count[b.dataset.draftStatus];});
    document.querySelectorAll('[data-draft-group]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.draftGroup===view.group)));
    $('draftSort').value=view.sort;
    const us=picked('us');
    $('draftBalance').textContent=us.length?'우리 팀 주 포지션: '+['DF','MF','FW'].map(g=>GROUP_LABEL[g]+' '+us.filter(e=>GROUPS[g].includes(e.roles[0])).length).join(' · ')+' · GK 가능 '+us.filter(e=>e.gk).length+(us.some(e=>!e.roles.length)?' · 미입력 '+us.filter(e=>!e.roles.length).length:''):'아직 우리 팀이 뽑은 선수가 없습니다.';
    const txt=nameKey(view.search);
    let rows=all.filter(e=>(view.status==='all'||(view.status==='open'?!e.pick:e.pick===view.status))&&inGroup(e,view.group)&&(!txt||nameKey(e.name).includes(txt)));
    if(view.sort==='name')rows.sort((a,b)=>a.name.localeCompare(b.name,'ko'));
    if(view.sort==='position')rows.sort((a,b)=>POSITION_ORDER.indexOf(primary(a))-POSITION_ORDER.indexOf(primary(b))||ranks.get(a.id)-ranks.get(b.id));
    if(view.status==='us'||view.status==='them')rows.sort((a,b)=>a.pickedAt-b.pickedAt);
    const line=e=>rowMarkup(e,ranks.get(e.id),numbers.get(e.id));
    let html='';
    if(view.status==='us'||view.status==='them')html=rows.map(line).join('');
    else{
      let last=null;
      for(const e of rows.filter(e=>!e.pick)){
        if(view.sort==='position'&&primary(e)!==last){last=primary(e);html+=`<li class="draft-heading">${last||'포지션 미입력'}</li>`;}
        html+=line(e);
      }
      const done=rows.filter(e=>e.pick);
      if(done.length)html+=`<li class="draft-heading">지명 완료 ${done.length}명</li>`+done.map(line).join('');
    }
    $('draftList').innerHTML=html||`<li class="emptyhint">${all.length?'조건에 맞는 선수가 없습니다.':'후보가 없습니다. ‘후보 추가’에서 밴드 투표 명단을 붙여넣으세요.'}</li>`;
    $('draftExportBtn').disabled=!us.length;
    $('draftClearPicks').disabled=!(count.us+count.them);
    $('draftClearAll').disabled=!all.length;
    const cloud={idle:'클라우드 확인 중…',saving:'저장 중…',saved:scope==='team'?'모두에게 저장됨':'내 계정에 저장됨',error:'이 기기에만 저장됨 · 연결되면 다시 저장합니다'}[cloudState];
    $('draftSync').textContent=(scope==='team'?'👥 감독·코치 공동 편집 · ':'🔒 나만 볼 수 있음 · ')+cloud;
    $('draftCopyTeam').hidden=scope==='personal'&&!window.HILFU_DRAFT_CLOUD?.hasRole();
    $('draftCopyTeam').textContent=scope==='team'?'내 개인 드래프트로 가져가기':'공동 드래프트로 보내기';
    $('draftCopyTeam').disabled=!all.length;
  }
  function refreshOfficialButton(){
    const n=picked('us').length,show=APP.isTeamEditor()&&!window.HILFU_TEAM?.isHistoryMode?.()&&scope==='team'&&n>0;
    $('officialDraftPanel').hidden=!show;
    if(show)$('officialDraftCount').textContent=`${draft.title?draft.title+' · ':''}우리 팀 지명 ${n}명`;
  }
  const say=message=>{$('draftMessage').textContent=message;};

  function openEntry(id){
    const e=id?byId(id):null;editingId=e?.id||null;
    $('draftEditTitle').textContent=e?'후보 수정':'후보 직접 추가';
    $('draftEditName').value=e?.name||'';$('draftEditMemo').value=e?.memo||'';
    $('draftEditGk').checked=Boolean(e?.gk);
    $('draftEditRank').value=e?live().findIndex(x=>x.id===e.id)+1:live().length+1;
    $('draftEditRoles').innerHTML=ROLE_OPTIONS.map(r=>`<label class="role-option"><input type="checkbox" value="${r}" ${e?.roles.includes(r)?'checked':''}><span>${r}</span></label>`).join('');
    fillPrimary(e?.roles[0]);editBase=e?{...formValues(),rank:$('draftEditRank').value}:null;
    $('draftEditDelete').hidden=!e;$('draftEditor').showModal();
  }
  const checkedRoles=()=>[...$('draftEditRoles').querySelectorAll('input:checked')].map(x=>x.value);
  function fillPrimary(preferred){
    const selected=checkedRoles(),sel=$('draftEditPrimary'),old=preferred??sel.value;
    sel.innerHTML=selected.length?selected.map(r=>`<option>${r}</option>`).join(''):'<option value="">가능 포지션을 먼저 선택하세요</option>';
    sel.value=selected.includes(old)?old:selected[0]||'';sel.disabled=!selected.length;
  }
  let editBase=null;
  function formValues(){
    const first=$('draftEditPrimary').value;
    return {name:$('draftEditName').value.trim(),roles:first?[first,...checkedRoles().filter(r=>r!==first)]:[],gk:$('draftEditGk').checked,memo:$('draftEditMemo').value.trim()};
  }
  function saveEntry(ev){
    ev.preventDefault();
    const name=$('draftEditName').value.trim();if(!name)return;
    if(live().some(e=>e.id!==editingId&&nameKey(e.name)===nameKey(name))){alert('이미 후보에 있는 이름입니다. 동명이인은 이름 뒤에 숫자를 붙여 구분하세요.');return;}
    const values=formValues();
    let e=editingId?byId(editingId):null;
    if(editingId&&!e){alert('다른 기기에서 삭제된 후보입니다.');$('draftEditor').close();return;}
    if(e){
      // 창을 연 동안 다른 코치가 고친 칸을 되돌리지 않도록 내가 바꾼 칸만 저장합니다.
      const changed=Object.fromEntries(Object.entries(values).filter(([k,v])=>JSON.stringify(v)!==JSON.stringify(editBase[k])));
      if(Object.keys(changed).length)touch(e,changed);
    }
    else{e=cleanEntry({...values,id:newId(),t:Date.now(),ord:Math.max(0,...live().map(x=>x.ord))+1});draft.entries.push(e);}
    const rank=Math.round(Number($('draftEditRank').value));
    if((!editBase||$('draftEditRank').value!==editBase.rank)&&rank>=1&&rank!==live().findIndex(x=>x.id===e.id)+1)moveTo(e,rank);
    commit();$('draftEditor').close();
  }

  function previewPaste(){
    const {found,unknown}=parseList($('draftPaste').value),unique=new Set(found.map(p=>nameKey(p.name)));
    $('draftPasteInfo').textContent=$('draftPaste').value.trim()?`${unique.size}명 인식`+(found.length>unique.size?` · 같은 이름 ${found.length-unique.size}건은 한 명으로 합쳐집니다`:'')+(unknown.length?` · 확인 필요 ${unknown.length}건 (이름이면 위에서 고쳐 주세요): `+unknown.slice(0,8).join(' / '):''):'';
    $('draftPasteApply').disabled=!found.length;
    return found;
  }
  async function readScreenshot(file){
    const info=$('draftPasteInfo');
    try{
      $('draftPaste').value=await APP.readImageText(file,m=>{info.textContent=m;});
      previewPaste();info.textContent+=' · 글자 인식은 틀릴 수 있으니 위 텍스트를 확인하세요.';
    }catch(error){info.textContent='사진 인식 실패: '+error.message+' · 명단을 직접 붙여넣으세요.';}
  }

  async function openImport(){
    const picks=picked('us');if(!picks.length)return;
    pendingImport=null;$('draftImportApply').disabled=true;
    $('draftImportBody').innerHTML='<p>공식 보드를 확인하는 중…</p>';$('draftImportStatus').textContent='';
    $('draftImport').showModal();
    try{
      const latest=await window.HILFU_TEAM.loadForDraft();
      const plan=planImport(latest.state,picks);
      pendingImport={...latest,picks};
      const names=list=>list.map(p=>esc(p.name)).join(', ')||'없음';
      $('draftImportBody').innerHTML=`<p><b>새로 추가 ${plan.add.length}명</b><br>${names(plan.add)}</p><p><b>그대로 유지 ${plan.keep.length}명</b><br>${names(plan.keep)}</p>`+
        (plan.others.length?`<p><b>이번에 뽑지 않은 기존 선수 ${plan.others.length}명</b><br>체크한 선수는 공식 명단과 현재 라인업에서 빠집니다.</p><div class="ocr-grid">${plan.others.map(p=>`<label class="ocr-name"><input type="checkbox" data-draft-remove value="${esc(p.id)}" ${isGuest(p.name)?'':'checked'}><span>${esc(p.name)}</span></label>`).join('')}</div>`:'')+
        '<p class="ocr-guidance">공식 보드에는 이름·포지션·GK 가능 여부만 올라갑니다. 우선순위, 메모, 출생연도, 상대 팀 지명은 올라가지 않습니다. 새 선수는 미참석으로 들어갑니다. 현재 경기 라인업을 기록으로 남기려면 먼저 공식 보드에서 ‘＋ 새 경기’로 보관하세요.</p>';
      $('draftImportApply').disabled=false;
    }catch(error){$('draftImportBody').innerHTML='';$('draftImportStatus').textContent=error.message;}
  }
  async function applyImport(){
    if(!pendingImport)return;
    const {state,revision,picks}=pendingImport,remove=[...document.querySelectorAll('[data-draft-remove]:checked')].map(x=>x.value);
    $('draftImportApply').disabled=true;$('draftImportStatus').textContent='공식 보드에 저장하는 중…';
    try{
      await window.HILFU_TEAM.commitDraft(revision,buildOfficialState(state,picks,remove));
      pendingImport=null;$('draftImport').close();APP.selectTab('roster');
    }catch(error){$('draftImportStatus').textContent='가져오기 실패: '+error.message+' · 창을 닫고 다시 시도하세요.';}
  }

  $('view-draft').addEventListener('click',ev=>{
    const t=ev.target.closest('button');if(!t)return;
    if(t.dataset.draftStatus){view.status=t.dataset.draftStatus;render();}
    else if(t.dataset.draftGroup){view.group=t.dataset.draftGroup;render();}
    else if(t.dataset.draftEdit)openEntry(t.dataset.draftEdit);
    else if(t.dataset.draftPick){
      const e=byId(t.dataset.id);if(!e)return;
      const pick=e.pick===t.dataset.draftPick?'':t.dataset.draftPick;
      touch(e,{pick,pickedAt:pick?Date.now():0});
      say(pick?`${e.name} → ${PICK_LABEL[pick]} 지명 (같은 버튼을 다시 누르면 취소)`:`${e.name} 지명 취소`);commit();
    }
  });

  // --- 꾹 눌러 끌어서 순위 옮기기 ---
  // 짧게 누르면 수정 창, 바로 밀면 스크롤, 꾹 누르면 줄이 떠올라 손가락을 따라옵니다.
  // 끌리는 줄은 DOM에서 떼지 않고 이웃 줄을 옮겨 터치 추적이 끊기지 않게 합니다.
  const listEl=$('draftList'),HOLD_MS=400,SLOP=9;
  let ignoreClickUntil=0,lastScrollAt=0;
  const openRow=el=>el?.classList?.contains('movable')?el:null;
  function placeAround(row){
    // 화면에 보이는 이웃 기준으로 실제 순위를 정합니다. 필터로 가려진 후보의 순서는 유지됩니다.
    const e=byId(row.dataset.row);if(!e)return;
    const next=openRow(row.nextElementSibling),prev=openRow(row.previousElementSibling),others=live().filter(x=>x.id!==e.id);
    const rankOf=el=>others.findIndex(x=>x.id===el.dataset.row);
    if(prev&&rankOf(prev)>=0)moveTo(e,rankOf(prev)+2);
    else if(next&&rankOf(next)>=0)moveTo(e,rankOf(next)+1);
  }
  function lift(){
    if(!drag||drag.lifted)return;
    const {row}=drag;drag.lifted=true;drag.liftY=drag.y;
    getSelection()?.removeAllRanges();
    drag.grab=drag.y-row.getBoundingClientRect().top;
    row.classList.add('dragging');$('view-draft').classList.add('sorting');
    try{listEl.setPointerCapture(drag.id);}catch{}
    navigator.vibrate?.(15);
    follow();drag.frame=requestAnimationFrame(autoScroll);
  }
  function movableRange(){
    const rows=listEl.querySelectorAll('.movable'),first=rows[0],last=rows[rows.length-1];
    return [first.offsetTop,last.offsetTop+last.offsetHeight];
  }
  // 떠 있는 줄과 이동 중인 이웃의 변형에 영향받지 않도록 offsetTop(배치 위치)으로만 계산합니다.
  function follow(){
    // 떠 있는 줄은 옮길 수 있는 후보 구역 안에서만 움직입니다.
    const {row}=drag,[min,max]=movableRange();
    const top=Math.max(min,Math.min(max-row.offsetHeight,drag.y-drag.grab-listEl.getBoundingClientRect().top)),bottom=top+row.offsetHeight;
    const mid=el=>el.offsetTop+el.offsetHeight/2;
    const swap=(el,where)=>{
      const from=el.offsetTop;row[where](el);drag.moved=true;
      if(!matchMedia('(prefers-reduced-motion: reduce)').matches)el.animate([{transform:`translateY(${from-el.offsetTop}px)`},{transform:'none'}],{duration:140,easing:'ease-out'});
    };
    // 떠 있는 줄의 가장자리가 이웃의 가운데를 넘으면 자리를 바꿉니다. 3px 여유로 떨림을 막습니다.
    let el;
    while((el=openRow(row.nextElementSibling))&&bottom-3>mid(el))swap(el,'before');
    while((el=openRow(row.previousElementSibling))&&top+3<mid(el))swap(el,'after');
    row.style.transform=`translateY(${top-row.offsetTop}px) scale(1.03)`;
  }
  function autoScroll(){
    if(!drag?.lifted)return;
    const y=drag.y,ceiling=$('draftBoard').getBoundingClientRect().bottom,floor=innerHeight-20;
    const listTop=listEl.getBoundingClientRect().top,[min,max]=movableRange();
    // 끝 쪽으로 실제로 끌었을 때만, 그리고 그 방향에 가려진 후보가 남아 있는 만큼만 스크롤합니다.
    const hiddenAbove=ceiling+6-(listTop+min),hiddenBelow=listTop+max-floor;
    const up=ceiling+35-y,down=y-(innerHeight-70);
    let step=0;
    if(up>0&&y<drag.liftY-SLOP&&hiddenAbove>0)step=-Math.min(14,up/5+2,hiddenAbove);
    else if(down>0&&y>drag.liftY+SLOP&&hiddenBelow>0)step=Math.min(14,down/5+2,hiddenBelow);
    if(step){window.scrollBy({top:step,behavior:'instant'});follow();}
    drag.frame=requestAnimationFrame(autoScroll);
  }
  listEl.addEventListener('pointerdown',ev=>{
    const row=openRow(ev.target.closest('.draft-row'));
    if(!row||drag||ev.button||ev.target.closest('.draft-pick'))return;
    ignoreClickUntil=0;
    // 흐르던 스크롤을 멈추려고 댄 손가락은 끌기도, 수정 창 열기도 하지 않습니다.
    if(ev.pointerType==='touch'&&Date.now()-lastScrollAt<150){ignoreClickUntil=Date.now()+1500;return;}
    drag={id:ev.pointerId,row,x:ev.clientX,y:ev.clientY,startY:ev.clientY,lifted:false,moved:false,stale:false};
    getSelection()?.removeAllRanges();
    drag.timer=setTimeout(lift,HOLD_MS);
  });
  // 줄이 누른 자리에서 벗어나도 놓침을 알 수 있도록 창 전체에서 추적합니다.
  window.addEventListener('pointermove',ev=>{
    if(drag?.id!==ev.pointerId)return;
    if(!drag.lifted){
      drag.y=ev.clientY;
      if(Math.hypot(ev.clientX-drag.x,ev.clientY-drag.startY)>SLOP)endDrag(ev);
      return;
    }
    drag.y=ev.clientY;follow();
  });
  function endDrag(ev){
    if(drag?.id!==ev.pointerId)return;
    const {row,lifted,moved,stale,frame,timer}=drag;clearTimeout(timer);cancelAnimationFrame(frame);drag=null;
    if(lifted){
      row.classList.remove('dragging');$('view-draft').classList.remove('sorting');row.style.transform='';
      ignoreClickUntil=Date.now()+400;
    }
    if(moved){placeAround(row);const e=byId(row.dataset.row);if(e)say(`${e.name} → ${live().indexOf(e)+1}순위`);commit();}
    else if(stale)setTimeout(render,0);
  }
  for(const type of ['pointerup','pointercancel'])window.addEventListener(type,endDrag);
  // 떠오른 뒤에는 화면 스크롤과 길게 누르기 메뉴를 막습니다. 떠오르기 전 밀기는 브라우저가 스크롤합니다.
  listEl.addEventListener('touchmove',ev=>{if(drag?.lifted)ev.preventDefault();},{passive:false});
  listEl.addEventListener('contextmenu',ev=>{if(drag||ev.target.closest('.movable'))ev.preventDefault();});
  document.addEventListener('selectstart',ev=>{if(drag)ev.preventDefault();});
  // 이미 선택된 글자가 브라우저 기본 끌기로 딸려 오지 않게 합니다.
  $('view-draft').addEventListener('dragstart',ev=>ev.preventDefault());
  window.addEventListener('scroll',()=>{
    lastScrollAt=Date.now();
    if(drag&&!drag.lifted)endDrag({pointerId:drag.id}); // 누르는 동안 화면이 흐르면 끌기로 보지 않습니다.
  },{passive:true});
  $('view-draft').addEventListener('click',ev=>{
    // 끌기를 놓을 때 생기는 클릭 한 번만 무시하고, 바로 이어서 누르는 지명 버튼은 받습니다.
    if(Date.now()<ignoreClickUntil&&!ev.target.closest('.draft-pick')){ev.preventDefault();ev.stopImmediatePropagation();}
    ignoreClickUntil=0;
  },true);
  listEl.addEventListener('keydown',ev=>{
    const main=ev.target.closest('.draft-main'),row=openRow(main?.closest('.draft-row'));
    if(!row||drag||!['ArrowUp','ArrowDown'].includes(ev.key))return;
    ev.preventDefault();
    const el=openRow(ev.key==='ArrowUp'?row.previousElementSibling:row.nextElementSibling);if(!el)return;
    if(ev.key==='ArrowUp')row.after(el);else row.before(el);
    placeAround(row);commit();
    [...listEl.querySelectorAll('.draft-main')].find(x=>x.dataset.draftEdit===row.dataset.row)?.focus();
  });
  $('draftBoardToggle').onclick=()=>{
    const folded=$('draftBoard').classList.toggle('folded');
    $('draftBoardToggle').textContent=folded?'펼치기':'접기';$('draftBoardToggle').setAttribute('aria-expanded',String(!folded));
  };
  $('draftCopyTeam').onclick=copyDraft;
  $('draftSort').onchange=e=>{view.sort=e.target.value;render();};
  $('draftSearch').oninput=e=>{view.search=e.target.value;render();};
  $('draftTitle').onchange=e=>{draft.title=e.target.value.trim().slice(0,40);draft.titleAt=Math.max(Date.now(),draft.titleAt+1);commit();};
  $('draftAddOne').onclick=()=>openEntry(null);
  $('draftAddMany').onclick=()=>{$('draftPaste').value='';previewPaste();$('draftPasteDialog').showModal();};
  $('draftPaste').oninput=previewPaste;
  $('draftPasteFile').onchange=e=>{const file=e.target.files?.[0];if(file)readScreenshot(file);e.target.value='';};
  $('draftPasteApply').onclick=()=>{const r=addCandidates(previewPaste());say(`${r.added}명 추가 · 기존 후보 ${r.updated}명 정보 보완`);commit();$('draftPasteDialog').close();};
  $('draftFromOfficial').onclick=async()=>{
    const button=$('draftFromOfficial');button.disabled=true;
    try{
      const players=await window.HILFU_TEAM.officialPlayers();
      const r=addCandidates(players.filter(p=>!isGuest(p.name)).map(p=>({name:p.name,roles:cleanRoles(p.roles),gk:Boolean(p.gkEligible),memo:p.memo||''})));
      say(`공식 보드에서 ${r.added}명 추가 · 기존 후보 ${r.updated}명의 빈 포지션·메모 채움`);commit();
    }catch(error){say('공식 명단 불러오기 실패: '+error.message);}
    finally{button.disabled=false;}
  };
  $('draftClearPicks').onclick=()=>{
    if(!confirm('우리 팀·상대 팀 지명을 모두 취소하고 새 드래프트를 준비할까요? 후보와 우선순위는 그대로 남습니다.'+teamText(' 감독·코치 모두의 화면에 반영됩니다.')))return;
    live().filter(e=>e.pick).forEach(e=>touch(e,{pick:'',pickedAt:0}));say('지명을 초기화했습니다.');commit();
  };
  $('draftClearAll').onclick=()=>{
    if(!confirm(`후보 ${live().length}명을 우선순위·메모까지 모두 삭제할까요?${teamText(' 감독·코치 모두의 화면에서 사라집니다.')} 되돌릴 수 없습니다.`))return;
    draft.entries=draft.entries.map(e=>e.deleted?e:tombstone(e));say('후보를 모두 삭제했습니다.');commit();
  };
  $('draftEditRoles').addEventListener('change',()=>fillPrimary());
  $('draftEditorForm').addEventListener('submit',saveEntry);
  $('draftEditDelete').onclick=()=>{
    const e=byId(editingId);if(!e||!confirm(e.name+' 후보를 삭제할까요?'))return;
    draft.entries=draft.entries.map(x=>x.id===e.id?tombstone(x):x);commit();$('draftEditor').close();
  };
  $('draftExportBtn').onclick=$('officialDraftBtn').onclick=openImport;
  $('draftImportApply').onclick=applyImport;
  $('draftLoginBtn').onclick=()=>$('cloudBtn').click();
  document.querySelectorAll('[data-draft-close]').forEach(b=>{b.onclick=()=>b.closest('dialog').close();});

  window.HILFU_DRAFT={
    // scope: team(공동 문서), personal(내 개인 문서), blocked(공동 문서 규칙이 아직 없음)
    setUser(next,nextScope='personal',message=''){
      if(next&&next===uid&&nextScope===scope){notice=message;render();return;}
      if(drag){clearTimeout(drag.timer);cancelAnimationFrame(drag.frame);drag=null;$('view-draft').classList.remove('sorting');}
      lastPickCount={us:0,them:0};
      uid=next||null;scope=nextScope;notice=message;draft=empty();cloudState='idle';
      if(uid&&scope!=='blocked')try{draft=clean(JSON.parse(localStorage.getItem(storeKey(uid,scope))));}catch{}
      for(const id of ['draftEditor','draftPasteDialog','draftImport'])if($(id).open)$(id).close();
      say('');render();APP.refreshDraftTab();
    },
    hasTeamCopy:id=>Boolean(localStorage.getItem(storeKey(id,'team'))),
    // 권한이 회수되면 이 기기에 남은 공동 드래프트 사본도 지웁니다.
    forgetTeam(id){localStorage.removeItem(storeKey(id,'team'));},
    // 공식 보드에서 탭을 보여 줄지: 공동 드래프트가 열렸거나, 권한은 있는데 안내가 필요할 때입니다.
    onOfficial:()=>Boolean(uid)&&(scope==='team'||scope==='blocked'),
    data:()=>JSON.parse(JSON.stringify(draft)),
    // 상대 참석자 배치용: 상대 지명 선수의 이름·포지션만 넘깁니다. 메모·순위·출생연도는 넘기지 않습니다.
    opponents:()=>uid&&scope!=='blocked'?picked('them').map(e=>({name:e.name,roles:[...e.roles],gk:e.gk})):[],
    mergeWith:(remote,local)=>merge(clean(remote),clean(local)),
    // 서버 내용을 합칩니다. 이 기기에만 있는 변경이 남아 있으면 true를 돌려줍니다.
    receive(remote){
      const server=clean(remote),merged=merge(server,draft);
      if(!same(merged,draft)){draft=merged;persist();}
      const dirty=!same(merged,server);
      cloudState=dirty?'saving':'saved';render();return dirty;
    },
    setCloudState(value){cloudState=value;render();},
    render,refresh:refreshOfficialButton
  };
  render();
})();
