// HILFU FC v8.23 - 비밀 링크 열람 · v8.22 감독·코치 공동 드래프트 · v8.18 분기 드래프트 개인 저장·공식 명단 반영 · v8.17 지난 경기 삭제(감독 전용) · v8.15 수동 복사 시 백업 생략, 공식 일반 수정 백업 및 경기 이력 유지
// Firebase 프로젝트의 공개 web config는 firebase-config.js에 있습니다.
const $ = id => document.getElementById(id);
const d = $('syncDialog');
const button = $('cloudBtn');
const badge = $('syncBadge');
const configHelp = $('cloudConfigHelp');
const signedOutPanel = $('cloudSignedOut');
const signedInPanel = $('cloudSignedIn');
const choosePanel = $('cloudChoose');
const statusLine = $('cloudStatus');
const syncedKey = uid => `hilfu-fc-last-cloud-v7-${uid}`;
const fingerprint = data => JSON.stringify(data);
let auth=null,db=null,currentUser=null,docRef=null,personalPaused=false;
let active=false,firstSnapshot=true,knownCloud=null,knownSignature=null,lastServerSignature=null;
let localDirty=false,writeRunning=false,pendingTimer=null,unsub=null;
let firestoreFns=null, authFns=null;
// v8.18: 개인 문서에는 state와 draft(드래프트)가 함께 있습니다. state를 저장할 때 draft를 지우지 않도록 필드를 지정합니다.
const PERSONAL_FIELDS={mergeFields:['state','version','updatedAt']};
const canonical=v=>JSON.stringify(v,(k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a<b?-1:1)):x);
let lastRemoteState=null;
function setStatus(message,kind=''){
  statusLine.textContent=message;
  badge.textContent=kind==='online'?'연결됨':kind==='warn'?'확인 필요':'미연결';
  badge.className='syncbadge'+(kind==='online'?' online':kind==='warn'?' warn':'');
  if(currentUser) $('cloudSyncState').textContent=message;
  const phase = /저장 실패|연결 실패|오류|충돌|확인 필요|동기화 실패|로그인 확인 실패/i.test(message)?'error'
    : /저장 완료/.test(message)?'saved'
    : /저장 중/.test(message)?'saving'
    : /저장 대기|선택하세요/.test(message)?'pending'
    : kind==='online'?'synced':'idle';
  window.HILFU_SYNC_UI?.set('personal',phase,message,{clearSaved:!currentUser});
  // 개인 동기화 준비 상태가 바뀌면 복사 버튼 활성 상태도 즉시 갱신합니다.
  if(window.HILFU_TEAM) setTeamButtons();
}
const setVisible = (element,visible) => {element.hidden=!visible;if(element===choosePanel && window.HILFU_TEAM)setTeamButtons();};
function pendingCount(){return JSON.parse(localStorage.getItem('hilfu-fc-app-v1')||'{}')?.players?.length||0;}
function choose(title,message,remoteExists){
  setVisible(choosePanel,true);$('cloudChoiceTitle').textContent=title;$('cloudChoiceMessage').textContent=message;
  $('cloudUseRemote').disabled=!remoteExists;
  $('cloudUseRemote').hidden=!remoteExists;
  setStatus('클라우드와 이 기기 데이터 중 사용할 쪽을 선택하세요.','warn');
}
function guard(){if(!window.HILFU_APP)throw Error('힐푸FC 앱이 아직 준비되지 않았습니다.');}
function syncReady(){return active&&currentUser&&docRef&&firestoreFns;}
const getLocal=()=>window.HILFU_APP.getData();
function acceptCloud(data){
  window.HILFU_APP.applyCloudData(data);
  localDirty=false;knownCloud=data;knownSignature=fingerprint(data);
  lastServerSignature=knownSignature;
  if(currentUser)localStorage.setItem(syncedKey(currentUser.uid),knownSignature);
  setStatus('실시간 동기화 연결됨 · 서버 최신 데이터 적용','online');
}
function clearCloudTimer(){if(pendingTimer){clearTimeout(pendingTimer);pendingTimer=null;}}
function resetSession(){
  clearCloudTimer();if(unsub){unsub();unsub=null;}
  active=false;firstSnapshot=true;knownCloud=null;knownSignature=null;lastServerSignature=null;
  localDirty=false;writeRunning=false;docRef=null;lastRemoteState=null;
  setVisible(choosePanel,false);
}
async function flush(){
  if(!syncReady()||!localDirty||writeRunning)return;
  clearCloudTimer();writeRunning=true;
  const data=getLocal(),signature=fingerprint(data);
  try {
    setStatus('변경사항 클라우드 저장 중…','warn');
    await firestoreFns.setDoc(docRef,{state:data,updatedAt:firestoreFns.serverTimestamp(),version:7},PERSONAL_FIELDS);
    // 저장하는 동안 추가 편집이 일어났다면 다시 저장합니다.
    lastServerSignature=signature;
    if(currentUser)localStorage.setItem(syncedKey(currentUser.uid),signature);
    localDirty=fingerprint(getLocal())!==signature;
    if(!localDirty)setStatus('실시간 동기화 연결됨 · 변경사항 저장 완료','online');
  }catch(error){
    localDirty=true;setStatus('저장 실패: '+error.message+' · 인터넷/Firestore 규칙을 확인해 주세요.','warn');
  }finally{writeRunning=false;if(localDirty&&syncReady())pendingTimer=setTimeout(flush,3000);if(window.HILFU_TEAM)setTeamButtons();}
}
window.HILFU_CLOUD={
  localChanged(data){
    if(!syncReady())return;
    const sig=fingerprint(data);
    if(sig===lastServerSignature)return;
    localDirty=true;clearCloudTimer();pendingTimer=setTimeout(flush,900);
    setStatus('변경사항 클라우드 저장 대기 중…','warn');
  }
};
function processSnapshot(snapshot){
  if(!currentUser||personalPaused)return;
  if(snapshot.metadata.hasPendingWrites)return;
  const remote=snapshot.exists()?snapshot.data()?.state??null:null;
  if(remote&&(!Array.isArray(remote.players)||!Array.isArray(remote.lineups))){
    setStatus('클라우드 데이터 구조가 올바르지 않습니다. 데이터 백업을 확인하세요.','warn');return;
  }
  // 드래프트만 저장된 알림이면 보드 내용은 그대로이므로 충돌 검사를 하지 않습니다.
  const remoteState=remote?canonical(remote):null;
  if(active&&remote&&remoteState===lastRemoteState)return;
  lastRemoteState=remoteState;
  knownCloud=remote;knownSignature=remote?fingerprint(remote):null;
  const localSignature=fingerprint(getLocal());
  if(!active){
    const previous=localStorage.getItem(syncedKey(currentUser.uid));
    if(remote&&knownSignature===localSignature){
      active=true;lastServerSignature=knownSignature;localStorage.setItem(syncedKey(currentUser.uid),knownSignature);
      setVisible(choosePanel,false);setStatus('실시간 동기화 연결됨 · 최신 상태','online');return;
    }
    if(remote&&previous===localSignature){
      active=true;acceptCloud(remote);setVisible(choosePanel,false);return;
    }
    if(!remote){
      choose('클라우드 데이터가 없습니다','이 기기 데이터를 첫 원본으로 클라우드에 올릴 수 있습니다. 먼저 JSON 백업을 권장합니다.',false);
    }else{
      choose('기존 데이터가 서로 다릅니다','클라우드 데이터가 이미 있습니다. 가져오기는 이 기기를 덮어쓰고, 올리기는 클라우드 전체를 덮어씁니다. 수정한 데이터가 있는 쪽을 선택하세요.',true);
    }
    return;
  }
  if(!remote){
    active=false;choose('클라우드 데이터가 삭제되었습니다','클라우드 문서가 없어졌습니다. 이 기기 데이터를 다시 올릴 수 있습니다.',false);return;
  }
  if(knownSignature===localSignature){
    lastServerSignature=knownSignature;localDirty=false;localStorage.setItem(syncedKey(currentUser.uid),knownSignature);
    setStatus('실시간 동기화 연결됨 · 최신 상태','online');return;
  }
  if(localDirty||writeRunning){
    // 원격 변경과 로컬 미전송 변경이 동시에 발생할 경우 무음 덮어쓰기 금지.
    clearCloudTimer();active=false;localDirty=false;
    choose('서로 다른 기기에서 동시에 수정했습니다','자동 덮어쓰기를 중단했습니다. 클라우드 또는 이 기기 중 보존할 데이터를 선택하세요.',true);
    return;
  }
  acceptCloud(remote);
}
async function configure(){
  const config=window.HILFU_FIREBASE_CONFIG;
  if(!config||Object.values(config).some(v=>typeof v!=='string'||!v.trim()||v.includes('YOUR_'))||!config.projectId||!config.appId){
    setVisible(configHelp,true);setStatus('Firebase 연결 설정이 아직 입력되지 않았습니다.','warn');return;
  }
  try{
    const [appSDK,authSDK,dbSDK]=await Promise.all([
      import('https://www.gstatic.com/firebasejs/13.2.0/firebase-app.js'),
      import('https://www.gstatic.com/firebasejs/13.2.0/firebase-auth.js'),
      import('https://www.gstatic.com/firebasejs/13.2.0/firebase-firestore.js')]);
    const firebaseApp=appSDK.initializeApp(config);
    makeViewerApp=()=>appSDK.initializeApp(config,'viewer');
    authFns=authSDK;firestoreFns=dbSDK;
    auth=authSDK.getAuth(firebaseApp);db=dbSDK.getFirestore(firebaseApp);
    setVisible(configHelp,false);
    setStatus('Firebase 준비 완료 · 공식 보드를 불러오는 중…');
    let firstAuthState=true;
    authSDK.onAuthStateChanged(auth,async user=>{
      const wasTeamMode=window.HILFU_APP?.isTeamMode()===true;
      resetSession();const previousUser=currentUser;currentUser=user;
      setVisible(signedInPanel,Boolean(user));setVisible(signedOutPanel,!user);
      if(user){guard();$('cloudAccount').textContent=(user.email||user.displayName||'Google 계정')+' · 로그인됨';}
      handleTeamAuth(user,previousUser);
      startDraftSync(user);
      window.HILFU_APP?.refreshBoardHeader?.();
      // 잠긴 화면에서 감독·코치가 로그인하면 바로 공식 보드를 엽니다.
      const shouldOpen=firstAuthState||wasTeamMode||openingOfficial||Boolean(lockMessage);
      firstAuthState=false;
      if(shouldOpen){
        const opened=await openOfficial({auto:true});
        if(!opened&&user&&!personalPaused)startPersonalSync();
      }else if(user&&!personalPaused){
        startPersonalSync();
      }else if(!user){
        setStatus('공식 팀 보드는 팀 비밀 링크로 열람합니다. 개인 클라우드 저장은 로그인 후 사용할 수 있습니다.');
      }
    },error=>setStatus('로그인 확인 실패: '+error.message,'warn'));
  }catch(e){setStatus('Firebase SDK 불러오기 실패: '+e.message+' · 인터넷 연결을 확인하세요.','warn');}
}
function startPersonalSync(){
  if(!currentUser||personalPaused||window.HILFU_APP?.isTeamMode())return;
  resetSession();
  setStatus('개인 클라우드 확인 중…','warn');
  docRef=firestoreFns.doc(db,'hilfuStates',currentUser.uid);
  unsub=firestoreFns.onSnapshot(docRef,processSnapshot,error=>setStatus('개인 동기화 실패: '+error.message,'warn'));
}
// === v8.22 분기 드래프트 ===
// 개인 보드 → 내 개인 문서의 draft 필드(본인만). 공식 보드 → hilfuDrafts/official(감독·승인된 코치 공동).
// 권한은 Firestore 규칙이 검사합니다. 여기의 확인은 화면에 무엇을 열지 고르기 위한 것입니다.
let draftUser=null,draftRole=null,draftMode=null;
let draftUnsub=null,draftTimer=null,draftRetry=null,draftRunning=false,draftPending=false,draftRef=null,draftSession=0;
const DRAFT_RULES='공동 드래프트를 쓰려면 Firebase 콘솔에 공동 드래프트 규칙(v8.22)을 게시한 뒤 새로고침하세요. 개인 보드의 드래프트는 그대로 쓸 수 있습니다.';
const isDenied=error=>error?.code==='permission-denied'||/insufficient permissions/i.test(error?.message||'');
const draftDoc=(user,mode)=>mode==='team'?firestoreFns.doc(db,'hilfuDrafts','official'):firestoreFns.doc(db,'hilfuStates',user.uid);
async function findDraftRole(user){
  let team;
  // v8.23: 감독·코치가 아니면 로그인해도 공식 보드를 바로 읽을 수 없습니다.
  try{team=await firestoreFns.getDoc(firestoreFns.doc(db,'hilfuTeams','official'));}
  catch(error){if(isDenied(error))return null;throw error;}
  if(team.data()?.ownerUid===user.uid)return 'owner';
  if(!user.emailVerified)return null;
  try{
    const acl=await firestoreFns.getDoc(firestoreFns.doc(db,'hilfuTeamAccess','official'));
    return (acl.data()?.editorEmails||[]).includes((user.email||'').toLowerCase())?'coach':null;
  }catch(error){if(isDenied(error))return null;throw error;}
}
function stopDraft(){
  // 보드를 바꾸기 직전 수정이 남아 있으면 원래 문서로 먼저 보냅니다. 실패해도 기기 사본에 남아 다음에 합쳐집니다.
  if(draftPending&&draftRef)pushDraft(draftRef,draftMode,window.HILFU_DRAFT.data()).catch(error=>console.warn('드래프트 저장 실패',error));
  draftPending=false;draftSession++;clearTimeout(draftTimer);clearTimeout(draftRetry);draftRef=null;
  if(draftUnsub){draftUnsub();draftUnsub=null;}
}
function startDraftSync(user){
  if(draftUser?.uid===user?.uid)return;
  stopDraft();draftUser=user;draftRole=null;draftMode=null;
  window.HILFU_DRAFT?.setUser(null);
  if(!user||!window.HILFU_DRAFT)return;
  switchDraft();
  resolveDraftRole(user);
}
async function resolveDraftRole(user){
  try{
    const role=await findDraftRole(user);if(draftUser!==user)return;
    draftRole=role;
    if(!role)window.HILFU_DRAFT.forgetTeam(user.uid);
    if(draftMode==='team'){draftMode=null;switchDraft();}else window.HILFU_DRAFT.render();
  }catch(error){
    if(draftUser!==user)return;
    console.warn('드래프트 권한 확인 실패',error);draftRetry=setTimeout(()=>{if(draftUser===user)resolveDraftRole(user);},5000);
  }
}
// 보고 있는 보드에 맞는 드래프트를 엽니다. 같은 보드에서 여러 번 불려도 다시 열지 않습니다.
function switchDraft(){
  if(!draftUser||!window.HILFU_DRAFT)return;
  const mode=window.HILFU_APP?.isTeamMode()?'team':'personal';
  if(mode===draftMode)return;
  stopDraft();draftMode=mode;
  const user=draftUser;
  if(mode==='team'&&!draftRole){
    // 권한 확인 전에는 이 기기에 공동 드래프트 사본이 있던 계정만 사본을 보여 줍니다(신호가 약한 운동장 대비).
    if(window.HILFU_DRAFT.hasTeamCopy(user.uid)){window.HILFU_DRAFT.setUser(user.uid,'team');window.HILFU_DRAFT.setCloudState('error');}
    else window.HILFU_DRAFT.setUser(null);
    return;
  }
  const session=draftSession;draftRef=draftDoc(user,mode);
  window.HILFU_DRAFT.setUser(user.uid,mode);
  draftUnsub=firestoreFns.onSnapshot(draftRef,snap=>{
    if(session!==draftSession||snap.metadata.hasPendingWrites||snap.metadata.fromCache)return;
    if(window.HILFU_DRAFT.receive(snap.data()?.draft))scheduleDraft(300);
  },async error=>{
    if(session!==draftSession)return;
    if(mode!=='team'||!isDenied(error)){window.HILFU_DRAFT.setCloudState('error');return;}
    // 공동 문서가 거부됨: 권한이 회수됐거나 규칙이 아직 게시되지 않은 경우입니다.
    draftPending=false;stopDraft();const now=draftSession;
    window.HILFU_DRAFT.setUser(null);
    let role;
    try{role=await findDraftRole(user);}catch{
      // 연결 문제로 확인하지 못했을 때는 기기 사본을 지우지 않고 다시 확인합니다.
      if(now===draftSession){draftRole=null;resolveDraftRole(user);}
      return;
    }
    if(now!==draftSession)return;
    draftRole=role;
    if(role)window.HILFU_DRAFT.setUser(user.uid,'blocked',DRAFT_RULES);else window.HILFU_DRAFT.forgetTeam(user.uid);
  });
}
function scheduleDraft(wait){clearTimeout(draftTimer);draftTimer=setTimeout(flushDraft,wait);}
// 서버의 최신 내용을 읽어 합친 뒤 저장하므로 동시에 고쳐도 서로의 변경이 남습니다.
function pushDraft(ref,mode,local){
  return firestoreFns.runTransaction(db,async tx=>{
    const snap=await tx.get(ref),draft=window.HILFU_DRAFT.mergeWith(snap.data()?.draft,local);
    writeDraft(tx,ref,mode,snap,draft);return draft;
  });
}
function writeDraft(tx,ref,mode,snap,draft){
  const data=mode==='team'?{draft,updatedAt:firestoreFns.serverTimestamp()}:{draft};
  if(snap.exists())tx.update(ref,data);else tx.set(ref,data);
}
async function flushDraft(){
  if(!draftRef)return;
  if(draftRunning){scheduleDraft(500);return;}
  draftRunning=true;draftPending=false;const session=draftSession;
  try{
    const saved=await pushDraft(draftRef,draftMode,window.HILFU_DRAFT.data());
    if(session===draftSession&&window.HILFU_DRAFT.receive(saved))scheduleDraft(300);
  }catch(error){
    if(session===draftSession){draftPending=true;console.warn('드래프트 저장 실패',error);window.HILFU_DRAFT.setCloudState('error');scheduleDraft(5000);}
  }finally{draftRunning=false;}
}
window.HILFU_DRAFT_CLOUD={
  changed(){if(!draftRef)return;draftPending=true;window.HILFU_DRAFT.setCloudState('saving');scheduleDraft(500);},
  modeChanged:switchDraft,
  hasRole:()=>Boolean(draftRole),
  async copyTo(mode,build){
    if(!draftUser||!draftRole)throw Error('감독 또는 승인된 코치 계정에서만 할 수 있습니다.');
    const ref=draftDoc(draftUser,mode);
    try{
      return await firestoreFns.runTransaction(db,async tx=>{
        const snap=await tx.get(ref),result=build(snap.data()?.draft);
        writeDraft(tx,ref,mode,snap,result.draft);return result;
      });
    }catch(error){throw mode==='team'&&isDenied(error)?Error(DRAFT_RULES):error;}
  }
};
// === v8.23 비밀 링크 열람 ===
// 감독·코치는 Google 로그인으로, 나머지 팀원은 주소의 #k=열쇠 로 공식 보드를 봅니다.
// 열쇠를 아는 기기는 익명 계정으로 등록되고, 서버 규칙이 그 열쇠가 지금 링크와 같은지 검사합니다.
// 익명 계정은 Google 로그인과 섞이지 않도록 별도의 Firebase 앱('viewer')에서만 씁니다.
const LINK_STORE='hilfu-fc-team-link-v1';
const LINK_NEEDED='팀 비밀 링크로 들어와야 볼 수 있습니다. 감독·코치에게 이번 분기 링크를 받아 여세요.';
const LINK_OLD='링크가 바뀌었습니다. 감독·코치에게 이번 분기 링크를 받아 다시 여세요.';
const LINK_ANON='Firebase 콘솔의 Authentication → 로그인 방법에서 익명 로그인을 켜야 비밀 링크가 작동합니다.';
let makeViewerApp=null,viewer=null,lockMessage='';
const lockError=message=>Object.assign(Error(message),{locked:true});
const keyInAddress=()=>/[#&]k=([\w-]{20,64})(?:&|$)/.exec(location.hash)?.[1]||'';
function savedKey(){try{return localStorage.getItem(LINK_STORE)||'';}catch{return '';}}
async function enterWithLink(){
  // 예전 링크를 다시 눌러도 이 기기에 등록된 새 링크가 있으면 그걸로 엽니다.
  const keys=[...new Set([keyInAddress(),savedKey()].filter(Boolean))];
  if(!keys.length)throw lockError(LINK_NEEDED);
  if(!viewer){const app=makeViewerApp();viewer={auth:authFns.getAuth(app),db:firestoreFns.getFirestore(app)};}
  await viewer.auth.authStateReady();
  if(!viewer.auth.currentUser){
    try{await authFns.signInAnonymously(viewer.auth);}
    catch(error){throw /operation-not-allowed|admin-restricted/.test(error.code||'')?lockError(LINK_ANON):error;}
  }
  const ref=firestoreFns.doc(viewer.db,'hilfuViewers',viewer.auth.currentUser.uid);
  for(const key of keys){
    try{await firestoreFns.setDoc(ref,{key,updatedAt:firestoreFns.serverTimestamp()});}
    catch(error){if(isDenied(error))continue;throw error;}
    try{localStorage.setItem(LINK_STORE,key);}catch{}
    return viewer.db;
  }
  throw lockError(LINK_OLD);
}
// 공식 보드를 읽고, 어느 연결로 읽었는지 함께 돌려줍니다. 로그인 계정으로 안 되면 비밀 링크로 읽습니다.
async function readOfficial(){
  const read=from=>firestoreFns.getDocFromServer(firestoreFns.doc(from,'hilfuTeams','official'));
  try{return {snap:await read(db),from:db};}
  catch(error){if(!isDenied(error))throw error;}
  const from=await enterWithLink();
  return {snap:await read(from),from};
}
// 이미 열린 화면에서 링크를 누르면 주소의 # 뒤만 바뀌므로 직접 새로 엽니다.
window.addEventListener('hashchange',()=>{if(keyInAddress()&&keyInAddress()!==savedKey())location.reload();});
function pausePersonal(){personalPaused=true;resetSession();}
function resumePersonal(){personalPaused=false;startPersonalSync();}
$('cloudBtn').onclick=()=>d.showModal();
$('closeSyncDialog').onclick=()=>d.close();
$('cloudLoginBtn').onclick=async()=>{
  if(!authFns||!auth)return;
  try{await authFns.signInWithPopup(auth,new authFns.GoogleAuthProvider());}
  catch(e){setStatus('Google 로그인 실패: '+e.message+' · GitHub Pages 도메인을 인증 허용 도메인에 추가했는지 확인하세요.','warn');}
};
$('cloudLogoutBtn').onclick=async()=>{if(auth)await authFns.signOut(auth);};
$('cloudUseRemote').onclick=()=>{if(personalPaused)return;
  if(!knownCloud)return;
  if(!confirm('클라우드 데이터를 이 기기로 불러옵니다. 현재 이 기기 데이터는 덮어써집니다. 백업하셨나요?'))return;
  active=true;acceptCloud(knownCloud);setVisible(choosePanel,false);
};
$('cloudUploadLocal').onclick=async()=>{if(personalPaused){setStatus('공식 팀 보드 사용 중에는 개인 동기화를 변경할 수 없습니다. 개인 보드로 돌아가세요.','warn');return;}
  if(!currentUser||!docRef)return;
  if(knownCloud&&!confirm('이 기기 데이터를 클라우드에 올리면 다른 기기의 공유 데이터도 바뀝니다. 계속할까요?'))return;
  if(!knownCloud&&!confirm('이 기기 데이터를 첫 클라우드 원본으로 올릴까요?'))return;
  active=true;setVisible(choosePanel,false);localDirty=true;
  await flush();
};
configure();


// === v8 공식 팀 보드 & 이메일 기반 편집 권한 ===
// 프로젝트 내 공식 상태는 hilfuTeams/official 한 문서에 보관합니다.
// 읽기: 비밀 링크로 들어온 사람과 감독·코치. 수정: 인증된 감독 UID 또는 승인된 코치 이메일만 허용.
const TEAM_ID='official';
let teamDb=null; // 공식 보드를 읽는 연결: 감독·코치는 db, 링크로 들어온 사람은 viewer.db
let teamUser=null,teamRef=null,aclRef=null,teamActive=false,teamRole='viewer';
let teamUnsub=null,aclUnsub=null,aclEmails=[],teamKnown=null,teamRevision=0;
let teamLastSig=null,teamDirty=false,teamWriting=false,teamTimer=null,teamConflict=false;
let historyView=null;
const historyDialog=$('matchHistoryDialog'),newMatchDialog=$('matchNewDialog');
const teamStatusEl=$('teamStatus');
const setTeamStatus=(message)=>{
  teamStatusEl.textContent=message;
  // 로그인 상태와 공개 보드 연결 상태를 혼동하지 않도록 따로 반영합니다.
  if(!currentUser){
    const failed=/실패|오류|충돌|접근할 수 없|권한 없음/.test(message);
    badge.textContent=teamActive?(failed?'확인 필요':'공식 연결'):'미연결';
    badge.className='syncbadge'+(teamActive?(failed?' warn':' online'):'');
  }
  const phase = /실패|오류|충돌|권한 없음|접근할 수 없/.test(message)?'error'
    : /저장 완료|반영했습니다|복사했습니다/.test(message)?'saved'
    : /저장 중|저장하는 중/.test(message)?'saving'
    : /저장 대기|저장되지 않은|변경사항 저장 대기/.test(message)?'pending'
    : /연결됨|실시간 갱신/.test(message)?'synced':'idle';
  window.HILFU_SYNC_UI?.set('team',phase,message,{clearSaved:!teamUser});
};
const validTeamData=(data)=>data&&Array.isArray(data.players)&&Array.isArray(data.lineups)&&data.lineups.length===5;
function setTeamButtons(){
  const signed=Boolean(teamUser);
  $('teamOpenBtn').disabled=!db;
  $('teamOpenBtn').hidden=teamActive;
  $('teamPersonalBtn').hidden=!teamActive||!signed;
  $('teamPublishBtn').hidden=!signed || teamActive || Boolean(teamKnown);
  $('teamOwnerPanel').hidden=!(signed && (!teamKnown || teamRole==='owner'));
  if(!teamActive)$('teamLinkPanel').hidden=true;
  $('teamOwnerUid').textContent=teamUser?.uid||'';
  $('teamInviteEmail').disabled=teamRole!=='owner';
  $('teamInviteBtn').disabled=teamRole!=='owner';
  const transferTools=$('teamTransferTools');
  transferTools.hidden=!signed||Boolean(historyView);
  $('teamCopyToPersonal').hidden=!teamActive||Boolean(historyView);
  $('teamCopyToOfficial').hidden=teamActive||Boolean(historyView);
  // 개인 보드의 로컬 데이터 자체를 복사하므로 클라우드 저장 대기 여부와 무관하게 사용 가능.
  // 개인 클라우드 충돌이 있어도 현재 이 기기에 보이는 개인 데이터를 복사할 수 있습니다.
  $('teamCopyToOfficial').disabled=!signed || !db;
}
function renderEditors(){
  const holder=$('teamEditorList');
  holder.replaceChildren();
  if(teamRole!=='owner'){return;}
  if(!aclEmails.length){const msg=document.createElement('span');msg.className='team-small';msg.textContent='추가된 편집자가 없습니다. 감독만 수정할 수 있습니다.';holder.appendChild(msg);}
  for(const email of aclEmails){
    const row=document.createElement('div');row.className='team-acl-row';
    const label=document.createElement('span');label.textContent=email;
    const btn=document.createElement('button');btn.className='btn small danger';btn.type='button';btn.textContent='권한 회수';
    btn.addEventListener('click',()=>removeEditor(email));
    row.append(label,btn);holder.append(row);
  }
}
function clearTeamTimers(){if(teamTimer){clearTimeout(teamTimer);teamTimer=null;}}
function clearTeamWatchers(){
  clearTeamTimers();if(teamUnsub){teamUnsub();teamUnsub=null;}if(aclUnsub){aclUnsub();aclUnsub=null;}
  teamDirty=false;teamWriting=false;teamConflict=false;
}
function handleTeamAuth(user,previousUser){
  if(teamActive && (!user || user.uid!==previousUser?.uid)){
    clearTeamWatchers();teamActive=false;window.HILFU_APP?.leaveTeamData();personalPaused=false;
  }
  teamDb=db;linkKey=null;
  teamUser=user;teamRole='viewer';aclEmails=[];teamKnown=null;teamRevision=0;teamLastSig=null;
  if(db&&firestoreFns){teamRef=firestoreFns.doc(db,'hilfuTeams',TEAM_ID);aclRef=firestoreFns.doc(db,'hilfuTeamAccess',TEAM_ID);}
  if(!user)setTeamStatus('공식 팀 보드는 팀 비밀 링크로 볼 수 있습니다. 수정하려면 감독·코치 로그인이 필요합니다.');
  else setTeamStatus('공식 팀 보드를 열면 감독이 공유한 최신 정보를 확인할 수 있습니다.');
  setTeamButtons();renderEditors();
}
async function checkTeamRole(){
  if(!teamUser||!teamKnown){teamRole='viewer';if(teamActive)window.HILFU_APP.setTeamEditable(false);setTeamButtons();return;}
  const user=teamUser;
  teamRole=teamKnown.ownerUid===user.uid?'owner':'viewer';
  if(aclUnsub){aclUnsub();aclUnsub=null;}
  if(!aclRef)return;
  if(teamRole==='owner'){
    aclUnsub=firestoreFns.onSnapshot(aclRef,snap=>{
      aclEmails=Array.isArray(snap.data()?.editorEmails)?snap.data().editorEmails:[];
      renderEditors();
    },error=>setTeamStatus('편집자 목록 확인 실패: '+error.message));
  }else{
    // 편집자는 자신이 이메일 허용 목록에 있을 때만 ACL 문서를 읽을 수 있습니다.
    try{
      const snapshot=await firestoreFns.getDoc(aclRef);
      const list=snapshot.data()?.editorEmails||[];
      if(user.emailVerified&&list.includes((user.email||'').toLowerCase())){
        teamRole='editor';
        aclUnsub=firestoreFns.onSnapshot(aclRef,async snap=>{
          const current=snap.data()?.editorEmails||[];
          if(!current.includes((teamUser?.email||'').toLowerCase()))revokeLocalEdit();
        },()=>revokeLocalEdit());
      }
    }catch{teamRole='viewer';}
  }
  if(teamActive&&!historyView)window.HILFU_APP.setTeamEditable(teamRole==='owner'||teamRole==='editor');
  setTeamButtons();loadTeamLink();
}
// 비밀 링크 관리: 감독은 만들고 바꾸고, 코치는 복사해서 전달만 합니다. 열쇠는 서버에만 있고 코드에는 없습니다.
let linkKey=null;
const linkRef=()=>firestoreFns.doc(db,'hilfuShareLink',TEAM_ID);
const linkUrl=()=>location.origin+location.pathname+'#k='+linkKey;
const LINK_RULES='아직 비밀 링크를 쓸 수 없습니다. Firebase 콘솔에 v8.23 규칙을 게시한 뒤 새로고침하세요.';
function renderTeamLink(message=''){
  const owner=teamRole==='owner';
  $('teamLinkPanel').hidden=!(teamActive&&(owner||teamRole==='editor'));
  $('teamLinkCopy').hidden=!linkKey;
  $('teamLinkShare').hidden=!linkKey||!navigator.share;
  $('teamLinkNew').hidden=!owner||linkKey===null;
  $('teamLinkNew').textContent=linkKey?'새 링크로 바꾸기':'비밀 링크 만들기';
  $('teamLinkStatus').textContent=message||(linkKey?'이 링크로 들어온 사람만 로그인 없이 공식 보드와 지난 경기를 볼 수 있습니다.'
    :linkKey===''?(owner?'아직 링크가 없어 감독·코치만 볼 수 있습니다. 링크를 만들어 팀원에게 보내세요.':'아직 링크가 없습니다. 감독이 만들면 여기서 복사할 수 있습니다.'):'링크 확인 중…');
}
async function loadTeamLink(){
  linkKey=null;renderTeamLink();
  if(!canEditTeam())return;
  const user=teamUser;
  try{
    const snap=await firestoreFns.getDocFromServer(linkRef());if(teamUser!==user)return;
    linkKey=snap.data()?.key||'';renderTeamLink();
  }catch(error){if(teamUser===user)renderTeamLink(isDenied(error)?LINK_RULES:'링크 확인 실패: '+error.message);}
}
async function newTeamLink(){
  if(teamRole!=='owner'||linkKey===null)return;
  if(linkKey&&!confirm('링크를 새로 바꿀까요?\n\n지금 링크로 보던 사람은 모두 못 보게 되고, 새 링크를 다시 보내야 합니다. 감독·코치 로그인은 그대로 됩니다.'))return;
  const button=$('teamLinkNew');button.disabled=true;
  const key=btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18)))).replace(/\+/g,'-').replace(/\//g,'_');
  try{
    await firestoreFns.setDoc(linkRef(),{key,updatedAt:firestoreFns.serverTimestamp()});
    linkKey=key;renderTeamLink('✅ 새 링크를 만들었습니다. 복사해서 이번 분기 팀원에게만 보내세요.');
  }catch(error){renderTeamLink(isDenied(error)?LINK_RULES:'링크 만들기 실패: '+error.message);}
  finally{button.disabled=false;}
}
async function copyTeamLink(){
  try{await navigator.clipboard.writeText(linkUrl());renderTeamLink('✅ 링크를 복사했습니다. 이번 분기 팀원에게만 보내세요.');}
  catch{prompt('아래 링크를 길게 눌러 복사하세요.',linkUrl());}
}
function revokeLocalEdit(){
  teamRole='viewer';teamDirty=false;clearTeamTimers();
  if(teamKnown?.state)window.HILFU_APP.enterTeamData(teamKnown.state,false);
  else window.HILFU_APP.setTeamEditable(false);
  setTeamStatus('편집 권한이 해제되었습니다. 미전송 변경은 공식 자료에 반영되지 않으며 이제 열람만 할 수 있습니다.');
}
function snapshotTeam(snap){
  if(!teamActive||snap.metadata.hasPendingWrites)return;
  if(!snap.exists()){
    setTeamStatus('공식 팀 데이터가 삭제되거나 접근할 수 없습니다.');return;
  }
  const raw=snap.data(),newData=raw.state;
  if(!validTeamData(newData)){setTeamStatus('공식 팀 데이터 형식이 올바르지 않습니다.');return;}
  const signature=fingerprint(newData),nextRevision=Number(raw.revision)||0;
  if(teamDirty && !teamWriting && signature!==fingerprint(window.HILFU_APP.getData()) && nextRevision!==teamRevision){
    teamConflict=true;clearTeamTimers();
    setTeamStatus('⚠️ 동시 수정 감지: 서버가 먼저 변경되었습니다. 내 수정은 아직 서버에 저장되지 않았습니다. JSON 백업 후 공식 팀 보드를 다시 여세요.');
    return;
  }
  teamKnown=raw;teamRevision=nextRevision;teamLastSig=signature;
  if(teamDirty||teamWriting||historyView)return;
  window.HILFU_APP.enterTeamData(newData,teamRole==='owner'||teamRole==='editor');
  setTeamStatus(`공식 팀 보드 연결됨 · ${teamRole==='owner'?'감독':teamRole==='editor'?'편집자':'열람 전용'} · 실시간 갱신`);
}
let openingOfficial=false;
async function openOfficial({auto=false}={}){
  if(!db||!firestoreFns){
    setTeamStatus('Firebase 초기화 중입니다. 잠시 뒤 다시 시도해 주세요.');
    if(!auto)d.showModal();
    return false;
  }
  if(teamActive){
    if(historyView)await returnCurrentMatch();
    if(!auto&&d.open)d.close();return true;
  }
  try{
    setTeamStatus('공식 팀 데이터를 확인하는 중…');
    openingOfficial=true;
    const user=teamUser,{snap,from}=await readOfficial();
    if(teamUser!==user)return false; // 읽는 사이 로그인 계정이 바뀌면 새 계정 쪽에서 다시 엽니다.
    openingOfficial=false;lockMessage='';teamDb=from;
    teamRef=firestoreFns.doc(teamDb,'hilfuTeams',TEAM_ID);aclRef=firestoreFns.doc(db,'hilfuTeamAccess',TEAM_ID);
    if(!snap.exists()){
      teamKnown=null;
      setTeamStatus('아직 공식 팀 보드가 게시되지 않았습니다. 감독이 공식 보드를 최초 게시해야 합니다.');
      setTeamButtons();if(!auto)d.showModal();
      return false;
    }
    const raw=snap.data();
    if(!validTeamData(raw.state))throw Error('공식 보드 데이터가 올바르지 않습니다.');
    clearTeamWatchers();pausePersonal();
    teamActive=true;teamKnown=raw;teamRevision=Number(raw.revision)||0;teamLastSig=fingerprint(raw.state);
    window.HILFU_APP.enterTeamData(raw.state,false);
    setTeamButtons();
    await checkTeamRole();
    teamUnsub=firestoreFns.onSnapshot(teamRef,snapshotTeam,async err=>{
      if(!isDenied(err)||canEditTeam()){setTeamStatus('공식 팀 보드 실시간 수신 실패: '+err.message);return;}
      // 보는 중에 링크가 바뀐 경우: 화면을 닫고 새 링크가 필요하다고 알립니다.
      await leaveOfficial();lockBoard(LINK_OLD);
    });
    if(!auto)window.scrollTo({top:0,behavior:'smooth'});
    if(d.open)d.close();
    return true;
  }catch(error){
    openingOfficial=false;
    clearTeamWatchers();teamActive=false;resumePersonal();
    if(window.HILFU_APP.isTeamMode())window.HILFU_APP.leaveTeamData();
    const detail=isDenied(error)?LINK_NEEDED:error.message;
    if(error.locked||isDenied(error)){lockBoard(detail);if(!auto)d.showModal();return false;}
    setTeamStatus('공식 보드 읽기 실패: '+detail);
    if(auto)setStatus('공식 보드 불러오기 실패: '+detail,'warn');
    else d.showModal();
    return false;
  }
}
function lockBoard(message){
  lockMessage=message;setTeamStatus('🔒 '+message);
  // 잠금 이유는 위쪽 배너와 팀 상태에 나오므로 개인 상태에는 저장 위치만 알립니다.
  if(!currentUser)setStatus('연습용 보드의 내용은 이 기기에만 저장됩니다.');
  window.HILFU_APP.refreshBoardHeader();
}
async function leaveOfficial(){
  if(!teamActive)return;
  clearTeamWatchers();teamActive=false;teamRole='viewer';historyView=null;
  // Keep the last known official snapshot only as a UI hint; every write rereads from the server.
  window.HILFU_APP.leaveTeamData();resumePersonal();setTeamButtons();
  setTeamStatus('개인 보드로 돌아왔습니다.');
}
async function firstPublish(){
  if(!teamUser||teamActive)return;
  if(!confirm('현재 개인 보드의 선수·라인업·전술을 공식 팀 보드로 처음 게시할까요? 게시된 내용은 비밀 링크를 받은 팀원이 열람할 수 있습니다. 먼저 JSON 백업을 권장합니다.'))return;
  try{
    teamRef=firestoreFns.doc(db,'hilfuTeams',TEAM_ID);aclRef=firestoreFns.doc(db,'hilfuTeamAccess',TEAM_ID);
    if((await firestoreFns.getDoc(teamRef)).exists()){setTeamStatus('이미 공식 보드가 있습니다. 기존 공식 보드를 먼저 열어주세요.');return;}
    const data=window.HILFU_APP.getData();
    // 규칙에서 하드코딩된 감독 UID와 인증 UID가 일치할 때만 생성됩니다.
    await firestoreFns.setDoc(teamRef,{ownerUid:teamUser.uid,state:data,revision:1,version:8,updatedAt:firestoreFns.serverTimestamp()});
    // 첫 게시 후 권한 설정 문서 생성. 실패하더라도 감독은 이후 수정·재시도 가능.
    try{await firestoreFns.setDoc(aclRef,{ownerUid:teamUser.uid,editorEmails:[],updatedAt:firestoreFns.serverTimestamp()});}
    catch(error){setTeamStatus('공식 보드는 게시됐지만 편집자 설정 생성 실패: '+error.message);}
    await openOfficial();
  }catch(error){setTeamStatus('최초 게시 실패: '+error.message+' · Firestore 규칙의 감독 UID와 게시 상태를 확인하세요.');}
}
async function setEditors(emails){
  if(teamRole!=='owner'||!teamUser||!aclRef)return;
  const cleaned=[...new Set(emails.map(x=>x.trim().toLowerCase()))];
  if(cleaned.length>20){setTeamStatus('편집자는 최대 20명까지 등록할 수 있습니다.');return;}
  try{
    await firestoreFns.setDoc(aclRef,{ownerUid:teamUser.uid,editorEmails:cleaned,updatedAt:firestoreFns.serverTimestamp()});
    aclEmails=cleaned;renderEditors();setTeamStatus(`편집자 ${cleaned.length}명 등록됨. 해당 Google 계정으로 로그인하면 수정 가능합니다.`);
  }catch(error){setTeamStatus('권한 수정 실패: '+error.message+' · Firestore 보안 규칙을 확인하세요.');}
}
function inviteEditor(){
  if(teamRole!=='owner')return;
  const email=$('teamInviteEmail').value.trim().toLowerCase();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){setTeamStatus('올바른 이메일 주소를 입력하세요.');return;}
  if(aclEmails.includes(email)){setTeamStatus('이미 등록된 이메일입니다.');return;}
  if(!confirm(`${email} 계정에 공식 보드 수정 권한을 부여할까요?`))return;
  setEditors([...aclEmails,email]);$('teamInviteEmail').value='';
}
function removeEditor(email){
  if(teamRole!=='owner'||!confirm(email+' 계정의 수정 권한을 회수할까요?'))return;
  setEditors(aclEmails.filter(x=>x!==email));
}
function triggerTeamSave(data){
  if(!teamActive||historyView||!['owner','editor'].includes(teamRole)||teamConflict)return;
  if(fingerprint(data)===teamLastSig && !teamDirty)return;
  teamDirty=true;clearTeamTimers();teamTimer=setTimeout(flushOfficial,1100);
  setTeamStatus('공식 팀 변경사항 저장 대기 중…');
}
async function commitTeamChangeWithBackup(ref,expected,state,reason){
  const run=async includeBackup=>firestoreFns.runTransaction(db,async tx=>{
    const snap=await tx.get(ref);
    if(!snap.exists()||Number(snap.data().revision)!==expected)throw Error('동시 편집 충돌');
    if(includeBackup){
      tx.set(firestoreFns.doc(db,'hilfuTeamBackups','slot'+(expected%10)),
        {state:snap.data().state,sourceRevision:expected,reason,actorUid:teamUser.uid,createdAt:firestoreFns.serverTimestamp()});
    }
    tx.update(ref,{state,revision:expected+1,version:8,updatedAt:firestoreFns.serverTimestamp()});
  });
  try{
    await run(true);
    return true;
  }catch(error){
    // 콘솔에 새 규칙이 아직 게시되지 않았을 때에도 기존 공식 저장은 유지합니다.
    // 백업 없이 성공한 경우 명시적으로 안내합니다. 권한 없는 수정은 기존 보안 규칙이 차단합니다.
    if(error.code!=='permission-denied'&&!/Missing or insufficient permissions/i.test(error.message||''))throw error;
    await run(false);
    return false;
  }
}
async function flushOfficial(){
  if(!teamActive||historyView||!teamDirty||teamWriting||teamConflict||!['owner','editor'].includes(teamRole))return;
  clearTeamTimers();teamWriting=true;
  setTeamStatus('공식 팀 변경사항 서버 저장 중…');
  const state=window.HILFU_APP.getData(),sig=fingerprint(state),expected=teamRevision;
  try{
    const backedUp=await commitTeamChangeWithBackup(teamRef,expected,state,'공식 보드 수정 전');
    teamRevision=expected+1;teamLastSig=sig;
    teamDirty=fingerprint(window.HILFU_APP.getData())!==sig;
    setTeamStatus(teamDirty?'추가 변경사항 저장 대기 중…':backedUp?'공식 팀 보드 저장 완료 · 자동 백업됨 · 실시간 반영됨':'공식 팀 보드 저장 완료 · ⚠ 자동 백업 비활성: Firebase 규칙 v8.4 게시 필요');
  }catch(error){
    if(/동시 편집 충돌|ABORTED|permission-denied/i.test(error.message||'')){
      teamConflict=true;setTeamStatus('저장 충돌 또는 권한 없음: '+error.message+' · 데이터를 백업한 뒤 공식 보드를 다시 여세요.');
    }else{setTeamStatus('공식 보드 저장 오류: '+error.message+' · 재시도 예정');}
  }finally{
    teamWriting=false;
    if(teamDirty&&!teamConflict&&teamActive)teamTimer=setTimeout(flushOfficial,2200);
  }
}
// === v8.15 개인 ↔ 공식 보드 일회성 복사 ===
// 복사 시 백업/복원 스냅샷은 생성하지 않습니다. 일반 공식 수정·새 경기의 백업은 그대로 유지합니다.
const PERSONAL_KEY='hilfu-fc-app-v1';
async function copyOfficialToPersonal(){
  if(!teamActive||!teamUser||!teamRef)return;
  if(teamDirty||teamWriting||teamConflict){
    setTeamStatus('공식 보드에 저장 대기 중인 변경이나 충돌이 있습니다. 먼저 저장 상태를 확인하세요.');return;
  }
  if(!confirm('최신 공식 보드 전체(선수·참석·5쿼터·전술·스코어)를 내 개인 보드로 복사할까요?\n\n이 기기 개인 데이터와 개인 Firebase의 기존 내용이 교체됩니다. 공식 보드는 그대로 유지됩니다. 복사 전 자동 백업은 생성하지 않습니다.'))return;
  const button=$('teamCopyToPersonal');button.disabled=true;
  try{
    setTeamStatus('최신 공식 팀 보드를 확인하고 개인 보드에 복사하는 중…');
    const latest=await firestoreFns.getDocFromServer(teamRef);
    if(!latest.exists()||!validTeamData(latest.data().state))throw Error('공식 데이터가 없습니다.');
    if(Number(latest.data().revision)!==teamRevision)throw Error('다른 기기에서 공식 보드가 변경됐습니다. 공식 보드를 다시 연 뒤 복사하세요.');
    const personalRef=firestoreFns.doc(db,'hilfuStates',teamUser.uid);
    const copy=JSON.parse(JSON.stringify(latest.data().state));
    // 개인 클라우드 저장에 성공한 뒤 로컬 개인 보드도 동일한 상태로 변경합니다.
    await firestoreFns.setDoc(personalRef,{state:copy,version:8,updatedAt:firestoreFns.serverTimestamp()},PERSONAL_FIELDS);
    const previousPersonal=(()=>{try{return JSON.parse(localStorage.getItem(PERSONAL_KEY)||'{}')||{};}catch{return {};}})();
    localStorage.setItem(PERSONAL_KEY,JSON.stringify({...previousPersonal,...copy}));
    localStorage.setItem(syncedKey(teamUser.uid),fingerprint(copy));
    await leaveOfficial();
    setTeamStatus('✅ 공식 보드를 내 개인 보드로 복사했습니다. 공식 보드는 변경되지 않았습니다.');
    if(!d.open)d.showModal();
  }catch(error){
    setTeamStatus('공식 → 개인 복사 실패: '+error.message+' · 개인 클라우드 및 저장 상태를 확인하세요.');
  }finally{
    button.disabled=false;setTeamButtons();
  }
}
async function commitOfficialCopyWithoutBackup(ref,expected,state){
  // 공식 변경사항과 revision 확인을 한 거래로 묶고 백업 컬렉션은 건드리지 않습니다.
  await firestoreFns.runTransaction(db,async tx=>{
    const latest=await tx.get(ref);
    if(!latest.exists()||Number(latest.data().revision)!==expected)throw Error('동시 편집 충돌: 다른 코치가 공식 보드를 수정했습니다. 최신 내용을 다시 확인하세요.');
    tx.update(ref,{state,revision:expected+1,version:8,updatedAt:firestoreFns.serverTimestamp()});
  });
}
async function requireOfficialEditor(raw){
  if(raw.ownerUid===teamUser.uid)return;
  let granted=false;
  try{
    const acl=await firestoreFns.getDocFromServer(firestoreFns.doc(db,'hilfuTeamAccess',TEAM_ID));
    granted=Boolean(teamUser.emailVerified)&&Array.isArray(acl.data()?.editorEmails)
      &&acl.data().editorEmails.includes((teamUser.email||'').toLowerCase());
  }catch{}
  if(!granted)throw Error('현재 Google 계정에 공식 보드 편집 권한이 없습니다. 감독 또는 승인된 코치 계정으로 로그인하세요.');
}
// v8.18 드래프트 결과를 공식 선수 명단에 반영합니다.
async function readOfficialForDraft(){
  if(!db||!firestoreFns)throw Error('Firebase 연결을 기다리는 중입니다. 잠시 뒤 다시 시도하세요.');
  const {snap}=await readOfficial();
  if(!snap.exists()||!validTeamData(snap.data()?.state))throw Error('공식 팀 보드가 없습니다.');
  return snap.data();
}
function assertOfficialIdle(){
  if(!teamUser)throw Error('감독 또는 승인된 코치 계정으로 로그인하세요.');
  if(historyView)throw Error('현재 경기로 돌아간 뒤 가져오세요.');
  if(teamActive&&(teamDirty||teamWriting||teamConflict))throw Error('공식 보드에 저장 대기 중인 변경이 있습니다. 저장이 끝난 뒤 다시 시도하세요.');
}
async function loadForDraft(){
  assertOfficialIdle();
  const raw=await readOfficialForDraft();await requireOfficialEditor(raw);
  return {state:JSON.parse(JSON.stringify(raw.state)),revision:Number(raw.revision)||0};
}
async function commitDraft(revision,next){
  assertOfficialIdle();
  const ref=firestoreFns.doc(db,'hilfuTeams',TEAM_ID);
  // 선수를 명단에서 뺄 수 있는 작업이므로 직전 백업까지 함께 저장될 때만 반영합니다.
  await firestoreFns.runTransaction(db,async tx=>{
    const current=await tx.get(ref);
    if(!current.exists()||Number(current.data().revision)!==revision)throw Error('다른 편집자가 방금 공식 보드를 수정했습니다.');
    tx.set(firestoreFns.doc(db,'hilfuTeamBackups','slot'+(revision%10)),
      {state:current.data().state,sourceRevision:revision,reason:'드래프트 명단 반영 전',actorUid:teamUser.uid,createdAt:firestoreFns.serverTimestamp()});
    tx.update(ref,{state:next,revision:revision+1,version:8,updatedAt:firestoreFns.serverTimestamp()});
  });
  if(teamActive){
    teamRevision=revision+1;teamLastSig=fingerprint(next);teamKnown={...teamKnown,state:next,revision:revision+1};
    window.HILFU_APP.enterTeamData(next,canEditTeam());
  }else await openOfficial();
  setTeamStatus('드래프트 명단을 공식 보드에 반영했습니다. 직전 상태는 📅 지난 경기의 자동 백업에 있습니다.');
}
async function copyPersonalToOfficial(){
  if(teamActive||!teamUser||!db||!firestoreFns)return;
  // 개인 동기화가 아직 저장 중이어도 이 기기 개인 보드의 현재 내용을 직접 복사할 수 있습니다.
  // 개인 클라우드가 아직 준비되지 않았어도 현재 화면의 개인 보드 데이터만 복사합니다.
  const data=window.HILFU_APP.getData();
  if(!validTeamData(data)){setTeamStatus('개인 보드에 복사할 선수·라인업 데이터가 없습니다.');return;}
  const button=$('teamCopyToOfficial');button.disabled=true;
  try{
    setTeamStatus('공식 보드 및 편집 권한을 확인하는 중…');
    const ref=firestoreFns.doc(db,'hilfuTeams',TEAM_ID);
    const {snap:latest}=await readOfficial();
    if(!latest.exists()||!validTeamData(latest.data()?.state))throw Error('공식 팀 보드가 없습니다. 먼저 공식 보드를 생성하세요.');
    const raw=latest.data(),rev=Number(raw.revision)||0;
    // 공식 보드에서 개인 보드로 돌아와도 teamRole이 viewer로 변경되므로 서버 데이터로 권한을 확인합니다.
    await requireOfficialEditor(raw);
    const copy=JSON.parse(JSON.stringify(data));
    const question='현재 이 기기에 표시된 개인 보드 전체를 공식 팀 보드에 반영할까요?\n\n공식 보드의 선수·참석·5쿼터·전술·스코어가 교체되고 팀원에게 즉시 공유됩니다. 개인 클라우드 데이터가 다르더라도 이 기기 화면의 내용만 복사합니다.\n\n복사 전 자동 백업은 생성하지 않습니다. 정말 복사할까요?';
    if(!confirm(question)){setTeamStatus('공식 보드 복사를 취소했습니다.');return;}
    if(fingerprint(window.HILFU_APP.getData())!==fingerprint(data)){
      throw Error('복사 확인 중 개인 보드 데이터가 변경됐습니다. 내용을 확인한 뒤 다시 실행하세요.');
    }
    setTeamStatus('개인 보드 내용을 공식 보드로 반영하는 중…');
    await commitOfficialCopyWithoutBackup(ref,rev,copy);
    const opened=await openOfficial();
    setTeamStatus(opened
      ?'✅ 개인 보드를 공식 팀 보드로 반영했습니다. 팀원에게 실시간 공유됩니다.'
      :'✅ 개인 보드의 공식 반영은 완료됐습니다. 공식 보드를 다시 열어 최신 데이터를 확인하세요.');
  }catch(error){
    setTeamStatus('개인 → 공식 복사 실패: '+error.message);
    if(!d.open)d.showModal();
  }finally{
    button.disabled=false;setTeamButtons();
  }
}
window.HILFU_AUTH={
  isSignedIn:()=>Boolean(currentUser)
};
$('boardEditLogin').onclick=()=>{
  if(!d.open)d.showModal();
};

 
// === v8.4: 과거 경기 및 자동 백업(감독·편집자 전용) ===
const canEditTeam=()=>Boolean(teamUser)&&['owner','editor'].includes(teamRole);
const safeTitle=(v,fallback='자체전')=>(String(v||'').trim().slice(0,80)||fallback);
const fmtDate=v=>v&&/^\d{4}-\d{2}-\d{2}$/.test(v)?v:'';
function textNode(tag,value,className){
  const el=document.createElement(tag);
  el.textContent=String(value);
  if(className)el.className=className;
  return el;
}
function actionButton(label,action){
  const btn=document.createElement('button');btn.type='button';btn.className='btn small';btn.textContent=label;
  btn.addEventListener('click',action);return btn;
}
function makeRow(title,description){
  const el=document.createElement('div');el.className='match-history-entry';
  el.append(textNode('b',title),textNode('span',description,'detail'));return el;
}
const matchesRef=()=>firestoreFns.collection(teamDb||db,'hilfuMatchArchive');
const backupsRef=()=>firestoreFns.collection(db,'hilfuTeamBackups');
async function returnCurrentMatch(){
  if(!historyView||!teamActive)return;
  try{
    setTeamStatus('현재 공식 경기 데이터를 서버에서 다시 확인하는 중…');
    const snap=await firestoreFns.getDocFromServer(teamRef);
    if(!snap.exists()||!validTeamData(snap.data().state))throw Error('공식 경기 데이터가 없습니다.');
    historyView=null;const data=snap.data();
    teamKnown=data;teamRevision=Number(data.revision)||0;teamLastSig=fingerprint(data.state);
    window.HILFU_APP.enterTeamData(data.state,canEditTeam());
    setTeamButtons();
    setTeamStatus('현재 공식 팀 보드 연결됨 · '+(canEditTeam()?'편집 가능':'열람 전용')+' · 실시간 갱신');
  }catch(error){
    setTeamStatus('현재 경기로 돌아가기 실패: '+error.message);
  }
}
async function viewArchivedMatch(docId){
  if(!teamActive){setTeamStatus('공식 팀 보드를 먼저 여세요.');return;}
  if(teamDirty||teamWriting||teamConflict){setTeamStatus('변경사항 저장 완료 또는 충돌 해결 후 과거 경기를 여세요.');return;}
  try{
    const docRef=firestoreFns.doc(teamDb,'hilfuMatchArchive',docId);
    const snap=await firestoreFns.getDocFromServer(docRef);
    if(!snap.exists()||!validTeamData(snap.data().state))throw Error('이전 경기 데이터를 찾을 수 없습니다.');
    const data=snap.data(),label=(data.date?data.date+' · ':'')+safeTitle(data.title);
    historyView={id:docId,label};
    window.HILFU_APP.enterTeamData(data.state,false);
    setTeamButtons();
    window.HILFU_APP.refreshBoardHeader();
    setTeamStatus('지난 경기 '+label+' · 열람 전용 · 공식 데이터 변경 없음');
    if(historyDialog.open)historyDialog.close();
    window.scrollTo({top:0,behavior:'smooth'});
  }catch(error){setTeamStatus('이전 경기 열기 실패: '+error.message);}
}
async function restoreOfficialState(docPath,description){
  if(!teamActive||!canEditTeam())return;
  if(teamDirty||teamWriting||teamConflict){setTeamStatus('현재 저장 대기 또는 충돌이 있습니다. 먼저 저장 상태를 확인하세요.');return;}
  if(!confirm(description+'을(를) 현재 공식 보드로 복원할까요?\n\n현재 공식 보드는 복원 전에 자동 백업됩니다. 팀원들에게 복원 내용이 즉시 공유됩니다.'))return;
  try{
    const restoreRef=firestoreFns.doc(db,...docPath);
    const saved=await firestoreFns.getDocFromServer(restoreRef);
    if(!saved.exists()||!validTeamData(saved.data().state))throw Error('복원할 자료가 더 이상 존재하지 않습니다.');
    const target=JSON.parse(JSON.stringify(saved.data().state));
    const snap=await firestoreFns.getDocFromServer(teamRef);
    if(!snap.exists())throw Error('현재 공식 보드가 없습니다.');
    const rev=Number(snap.data().revision)||0;
    if(rev!==teamRevision)throw Error('다른 편집자가 공식 보드를 변경했습니다. 최신 자료를 확인한 뒤 다시 시도하세요.');
    if(!confirm('최종 확인: 공식 보드 전체를 교체합니다. 기존 공식 자료는 최근 10개 자동 백업 중 하나로 보관됩니다. 진행할까요?'))return;
    setTeamStatus('복원 중 · 현재 공식 데이터를 먼저 보관합니다…');
    await firestoreFns.runTransaction(db,async tx=>{
      const current=await tx.get(teamRef);
      if(!current.exists()||Number(current.data().revision)!==rev)throw Error('다른 코치가 수정했습니다. 복원을 중단합니다.');
      tx.set(firestoreFns.doc(db,'hilfuTeamBackups','slot'+(rev%10)),
        {state:current.data().state,sourceRevision:rev,reason:'복원 작업 이전',actorUid:teamUser.uid,createdAt:firestoreFns.serverTimestamp()});
      tx.update(teamRef,{state:target,revision:rev+1,version:8,updatedAt:firestoreFns.serverTimestamp()});
    });
    historyView=null;teamRevision=rev+1;teamLastSig=fingerprint(target);
    window.HILFU_APP.enterTeamData(target,true);
    setTeamButtons();
    if(historyDialog.open)historyDialog.close();
    setTeamStatus('공식 팀 보드 복원 완료 · 팀원에게 실시간 반영됨');
  }catch(error){setTeamStatus('공식 보드 복원 실패: '+error.message);}
}
// v8.17: 지난 경기 삭제 · 감독(공식 보드 소유자)만 가능. 서버 규칙에서도 소유자만 허용합니다.
const isTeamOwner=()=>Boolean(teamUser)&&teamRole==='owner'&&teamKnown?.ownerUid===teamUser.uid;
async function deleteArchivedMatch(docId,label,row){
  if(!isTeamOwner()){setTeamStatus('지난 경기 삭제는 감독만 할 수 있습니다.');return;}
  if(historyView?.id===docId){setTeamStatus('지금 열람 중인 경기입니다. 현재 경기로 돌아간 뒤 삭제하세요.');return;}
  if(!confirm('지난 경기 "'+label+'"를 삭제할까요?\n\n삭제한 경기는 되살릴 수 없습니다. 현재 공식 보드와 자동 백업에는 영향이 없습니다.'))return;
  if(!confirm('최종 확인: "'+label+'" 경기 기록을 영구 삭제합니다.'))return;
  try{
    setTeamStatus('지난 경기 삭제 중…');
    await firestoreFns.deleteDoc(firestoreFns.doc(db,'hilfuMatchArchive',docId));
    row?.remove();
    const list=$('matchHistoryList');
    if(list&&!list.querySelector('.match-history-entry'))list.replaceChildren(textNode('p','보관된 이전 경기가 없습니다.'));
    setTeamStatus('지난 경기 "'+label+'" 삭제 완료');
  }catch(error){
    const denied=/permission|insufficient/i.test(String(error?.code||error?.message));
    setTeamStatus('지난 경기 삭제 실패: '+(denied?'서버 권한 없음 · Firestore 규칙(v8.17) 게시 여부를 확인하세요.':error.message));
  }
}
async function loadMatchHistory(){
  const list=$('matchHistoryList'),backupPanel=$('matchBackupPanel'),backupList=$('matchBackupList');
  list.replaceChildren(textNode('p','경기 이력을 읽어오는 중…'));
  backupList.replaceChildren();
  backupPanel.hidden=!canEditTeam();
  if(!db||!firestoreFns){list.replaceChildren(textNode('p','Firebase 연결을 먼저 확인하세요.'));return;}
  try{
    const q=firestoreFns.query(matchesRef(),firestoreFns.orderBy('createdAt','desc'),firestoreFns.limit(40));
    const snapshot=await firestoreFns.getDocs(q);
    list.replaceChildren();
    if(snapshot.empty)list.append(textNode('p','아직 보관된 이전 경기가 없습니다. 새 경기를 시작할 때 현재 경기가 자동 보관됩니다.'));
    for(const docSnap of snapshot.docs){
      const v=docSnap.data();if(!validTeamData(v.state))continue;
      const date=fmtDate(v.date);
      const row=makeRow((date?date+' · ':'')+safeTitle(v.title), '공식 보드 수정번호 '+(Number(v.sourceRevision)||0)+'에서 보관 · 읽기 전용');
      const actions=document.createElement('div');actions.className='sync-actions';
      actions.append(actionButton('경기 보기',()=>viewArchivedMatch(docSnap.id)));
      if(canEditTeam())actions.append(actionButton('이 경기로 복원',()=>restoreOfficialState(['hilfuMatchArchive',docSnap.id],safeTitle(v.title))));
      if(isTeamOwner()){
        const del=actionButton('🗑 삭제',()=>deleteArchivedMatch(docSnap.id,(date?date+' · ':'')+safeTitle(v.title),row));
        del.classList.add('danger');actions.append(del);
      }
      row.append(actions);list.append(row);
    }
  }catch(error){list.replaceChildren(textNode('p','지난 경기 목록 불러오기 실패: '+error.message+' · Firestore 규칙 게시 여부를 확인하세요.'));}
  if(!canEditTeam())return;
  try{
    const snapshot=await firestoreFns.getDocs(backupsRef());
    const docs=snapshot.docs.filter(x=>validTeamData(x.data()?.state)).sort((a,b)=>(b.data().sourceRevision||0)-(a.data().sourceRevision||0));
    backupList.replaceChildren();
    if(!docs.length)backupList.append(textNode('p','아직 자동 백업이 없습니다. 공식 보드를 수정하면 저장 직전 버전이 자동 보관됩니다.'));
    for(const snap of docs){
      const data=snap.data(),row=makeRow('공식 보드 수정번호 '+data.sourceRevision,'백업 사유: '+(data.reason||'자동 백업'));
      const actions=document.createElement('div');actions.className='sync-actions';
      actions.append(actionButton('이 버전 복원',()=>restoreOfficialState(['hilfuTeamBackups',snap.id],'수정번호 '+data.sourceRevision)));
      row.append(actions);backupList.append(row);
    }
  }catch(error){backupList.replaceChildren(textNode('p','자동 백업 목록 불러오기 실패: '+error.message+' · Firestore 보안 규칙을 확인하세요.'));}
}
async function createNewMatch(){
  const status=$('matchNewStatus'),btn=$('matchCreateBtn');
  if(!teamActive||historyView||!canEditTeam()){status.textContent='현재 공식 보드의 감독·승인 코치만 새 경기를 시작할 수 있습니다.';return;}
  if(teamDirty||teamWriting||teamConflict){status.textContent='현재 수정사항을 모두 서버에 저장하고 다시 시도하세요.';return;}
  const archiveTitle=safeTitle($('matchArchiveTitle').value,'이전 자체전');
  const date=fmtDate($('matchNewDate').value);
  const title=safeTitle($('matchNewTitle').value);
  if(!date){status.textContent='새 경기 날짜를 선택하세요.';return;}
  if(!confirm('현재 공식 경기를 "'+archiveTitle+'" 이름으로 보관하고 새 경기 "'+date+' '+title+'"를 시작할까요?\n\n선수 포지션은 유지하지만 참석·라인업·전술·점수는 초기화됩니다.'))return;
  btn.disabled=true;
  try{
    status.textContent='현재 공식 데이터 확인 및 경기 보관 중…';
    const previous=await firestoreFns.getDocFromServer(teamRef);
    if(!previous.exists()||!validTeamData(previous.data().state))throw Error('현재 공식 보드가 없습니다.');
    const rev=Number(previous.data().revision)||0;
    if(rev!==teamRevision)throw Error('다른 편집자가 방금 수정했습니다. 새로고침 후 다시 시도하세요.');
    const next=window.HILFU_APP.createNewMatchData(date,title);
    const archivedId=firestoreFns.doc(matchesRef());
    await firestoreFns.runTransaction(db,async tx=>{
      const current=await tx.get(teamRef);
      if(!current.exists()||Number(current.data().revision)!==rev)throw Error('동시 수정 감지 · 새 경기 시작을 중단합니다.');
      const original=current.data().state;
      tx.set(archivedId,{state:original,title:archiveTitle,date:fmtDate(original.match?.date),sourceRevision:rev,createdAt:firestoreFns.serverTimestamp(),actorUid:teamUser.uid});
      tx.set(firestoreFns.doc(db,'hilfuTeamBackups','slot'+(rev%10)),{state:original,sourceRevision:rev,reason:'새 경기 시작 전',actorUid:teamUser.uid,createdAt:firestoreFns.serverTimestamp()});
      tx.update(teamRef,{state:next,revision:rev+1,version:8,updatedAt:firestoreFns.serverTimestamp()});
    });
    teamRevision=rev+1;teamLastSig=fingerprint(next);teamKnown={...teamKnown,state:next,revision:rev+1};
    window.HILFU_APP.enterTeamData(next,true);
    setTeamButtons();
    setTeamStatus('새 경기 '+date+' '+title+' 시작 완료 · 이전 경기는 보관됨');
    if(newMatchDialog.open)newMatchDialog.close();
  }catch(error){status.textContent='새 경기 시작 실패: '+error.message;setTeamStatus('새 경기 시작 실패: '+error.message);}
  finally{btn.disabled=false;}
}
$('boardHistoryBtn').onclick=()=>{historyDialog.showModal();loadMatchHistory();};
$('closeMatchHistory').onclick=()=>historyDialog.close();
$('boardNewMatchBtn').onclick=()=>{
  if(!canEditTeam()||historyView)return;
  const old=teamKnown?.state?.match;
  $('matchArchiveTitle').value=old?.title?(old.date?old.date+' ':'')+old.title:'현재 자체전';
  const dt=new Date();const local=new Date(dt.getTime()-dt.getTimezoneOffset()*60000);
  $('matchNewDate').value=local.toISOString().slice(0,10);
  $('matchNewTitle').value='자체전';
  $('matchNewStatus').textContent='';
  newMatchDialog.showModal();
};
$('boardReturnOfficialBtn').onclick=returnCurrentMatch;
$('closeMatchNew').onclick=()=>newMatchDialog.close();
$('matchCreateBtn').onclick=createNewMatch;

$('teamCopyToPersonal').onclick=copyOfficialToPersonal;
$('teamCopyToOfficial').onclick=copyPersonalToOfficial;
window.HILFU_TEAM={lockMessage:()=>teamActive?'':lockMessage,loadForDraft,commitDraft,officialPlayers:async()=>(await readOfficialForDraft()).state.players,isActive:()=>teamActive,isHistoryMode:()=>Boolean(historyView),historyLabel:()=>historyView?.label||'',localChanged:triggerTeamSave,toggleMode:()=>teamActive?(historyView?returnCurrentMatch():leaveOfficial()):openOfficial()};
$('teamOpenBtn').onclick=openOfficial;
$('teamPersonalBtn').onclick=()=>{leaveOfficial();d.close();};
$('teamPublishBtn').onclick=firstPublish;
$('teamLinkNew').onclick=newTeamLink;
$('teamLinkCopy').onclick=copyTeamLink;
$('teamLinkShare').onclick=()=>navigator.share({title:'힐푸FC 팀 보드',url:linkUrl()}).catch(()=>{});
$('teamInviteBtn').onclick=inviteEditor;
$('teamInviteEmail').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();inviteEditor();}};
$('teamCopyUid').onclick=()=>{if(!teamUser)return;if(!navigator.clipboard?.writeText){setTeamStatus('위에 표시된 UID를 직접 선택해 복사하세요.');return;}navigator.clipboard.writeText(teamUser.uid).then(()=>setTeamStatus('UID를 복사했습니다. Firestore 규칙의 PASTE_OWNER_UID_HERE 자리에 입력하세요.')).catch(()=>setTeamStatus('위의 UID를 직접 복사하세요.'));};
setTeamButtons();
