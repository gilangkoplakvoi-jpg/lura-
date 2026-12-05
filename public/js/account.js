/* LURA - akun & sinkronisasi: playlist dan favorit disimpan di server, bukan hanya di browser */
let me=null,provs={},needInvite=false,bootDone=false,syncState='off',lastSync=0;
const K_DIRTY='lura_dirty',K_OWNER='lura_owner',K_SREV='lura_srev',K_ASKED='lura_asked';
let syncT=null,syncing=false,localRev=0;

async function apiReq(method,p,body){
  const r=await fetch('/api/'+p,{method,credentials:'same-origin',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
  let j={};try{j=await r.json()}catch(e){}
  if(!r.ok){const e=new Error(j.error||('Gagal ('+r.status+')'));e.status=r.status;e.data=j;throw e}
  return j;
}
const snapshot=()=>({favs,pls});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

/* ---------- status di menu & halaman akun ---------- */
function statusText(){
  if(syncState==='saving')return 'Menyimpan…';
  if(syncState==='error')return 'Belum tersimpan, akan dicoba lagi';
  if(syncState==='saved')return 'Tersimpan di server'+(lastSync?' · '+new Date(lastSync).toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit'}):'');
  return 'Tersambung';
}
function paintAcc(){
  const a=$('#n-acc');if(!a)return;
  a.querySelector('span').textContent=me?(me.display||me.name).split(' ')[0]:'Masuk';
  a.classList.toggle('in',!!me);
  a.querySelector('.sdot').dataset.s=me?syncState:'off';
  const st=$('#accStatus');if(st)st.textContent=statusText();
}
const setState=s=>{syncState=s;paintAcc()};

/* ---------- penggabungan & penerapan data ---------- */
function mergeData(srv,loc){
  const favM=[...loc.favs,...srv.favs].filter((t,i,a)=>a.findIndex(x=>x.videoId===t.videoId)===i);
  const byId=new Map(srv.pls.map(p=>[p.id,{...p,tracks:[...p.tracks]}]));
  const extra=[];
  loc.pls.forEach(p=>{
    const s=byId.get(p.id);
    if(!s){extra.push(p);return}
    p.tracks.forEach(t=>{if(!s.tracks.some(x=>x.videoId===t.videoId))s.tracks.push(t)});
  });
  return {favs:favM,pls:[...extra,...srv.pls.map(p=>byId.get(p.id))]};
}
function applyData(d){
  const changed=JSON.stringify({favs:d.favs,pls:d.pls})!==JSON.stringify(snapshot());
  favs=d.favs;pls=d.pls;store('lura_fav',favs);store('lura_pl',pls);paintFav();
  if(changed&&/^#\/(library|mypl|fav|account)/.test(location.hash))route();
}

/* ---------- kirim ke server (dengan penjaga bentrok antar-perangkat) ---------- */
async function pushNow(tries=0){
  if(!me)return true;
  if(syncing)return false;
  clearTimeout(syncT);syncing=true;const rev=localRev;setState('saving');
  try{
    const r=await apiReq('PUT','userdata',{...snapshot(),base:load_(K_SREV,null)});
    store(K_SREV,r.updated);store(K_OWNER,me.name);lastSync=Date.now();syncing=false;
    if(rev===localRev){store(K_DIRTY,0);setState('saved')}else syncT=setTimeout(pushNow,300);
    return true;
  }catch(e){
    syncing=false;
    if(e.status===409&&e.data&&tries<3){ // perangkat lain menyimpan lebih dulu: gabungkan lalu kirim ulang
      applyData(mergeData(e.data,snapshot()));store(K_SREV,e.data.updated);store(K_DIRTY,1);
      return pushNow(tries+1);
    }
    if(e.status===401){
      me=null;setState('off');
      toast('Sesi berakhir. Masuk lagi agar data tersimpan.');
      if(/^#\/account/.test(location.hash))route();
    }else{setState('error');syncT=setTimeout(pushNow,15000)}
    return false;
  }
}
window.onUserChanged=()=>{
  localRev++;if(!me)return;
  store(K_DIRTY,1);setState('saving');
  clearTimeout(syncT);syncT=setTimeout(pushNow,900);
};
async function flushNow(){
  clearTimeout(syncT);
  for(let n=0;syncing&&n<60;n++)await sleep(100);
  return load_(K_DIRTY,0)?pushNow():true;
}
/* tab ditutup/ditinggalkan: kirim perubahan terakhir sebelum hilang */
document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState!=='hidden'||!me||!load_(K_DIRTY,0))return;
  clearTimeout(syncT);
  try{fetch('/api/userdata',{method:'PUT',credentials:'same-origin',keepalive:true,headers:{'Content-Type':'application/json'},body:JSON.stringify({...snapshot(),base:load_(K_SREV,null)})}).catch(()=>{})}catch(e){}
});

/* ---------- setelah masuk / daftar / buka aplikasi ---------- */
async function afterAuth(user){
  me=user;setState('saving');
  try{
    const s=await apiReq('GET','userdata');
    const srv={favs:s.favs,pls:s.pls},owner=load_(K_OWNER,null);
    // data di perangkat milik akun lain -> jangan dicampur; data tamu (tanpa pemilik) -> digabung
    const data=owner&&owner!==user.name?srv:mergeData(srv,snapshot());
    store(K_SREV,s.updated);store(K_OWNER,user.name);
    applyData(data);
    if(JSON.stringify(data)!==JSON.stringify(srv)||!s.updated){store(K_DIRTY,1);await pushNow()}
    else{store(K_DIRTY,0);setState('saved')}
  }catch(e){setState('error');toast('Berhasil masuk, tetapi sinkronisasi gagal: '+e.message)}
  paintAcc();
}
async function syncStart(){ // saat aplikasi dibuka dan sesi masih berlaku
  if(load_(K_OWNER,null)!==me.name)return afterAuth(me); // data tamu / akun lain: gabung atau ganti dulu
  const s=await apiReq('GET','userdata');
  const dirty=load_(K_DIRTY,0),srev=load_(K_SREV,null);
  store(K_OWNER,me.name);
  if(!dirty){
    if(s.updated!==srev){applyData({favs:s.favs,pls:s.pls});store(K_SREV,s.updated)}
    else if(!s.updated&&(favs.length||pls.length)){store(K_DIRTY,1);return pushNow()}
    setState('saved');return;
  }
  if(s.updated!==srev){applyData(mergeData({favs:s.favs,pls:s.pls},snapshot()));store(K_SREV,s.updated)}
  return pushNow();
}

/* ---------- formulir masuk / daftar ---------- */
const brand=n=>`<svg class="brand"><use href="#b-${n}"/></svg>`;
const PROV_LABEL={google:'Google'};
function startSSO(p,mode='login'){
  if(Object.keys(provs).length&&!provs[p])return toast('Masuk dengan '+PROV_LABEL[p]+' belum disiapkan di server. Lihat README bagian Login Google.');
  location.href='/api/auth/start/'+p+'?mode='+mode;
}
function authHTML(mode,inModal){
  const reg=mode==='register';
  return `<div class="sso">
    <button type="button" class="btn alt sso-b" data-sso="google">${brand('google')}Lanjutkan dengan Google</button>
  </div><div class="or"><span>atau dengan nama pengguna</span></div>
  <form class="au" data-mode="${mode}" novalidate>
    <div class="au-tabs"><button type="button" data-au="login" class="${reg?'':'on'}">Masuk</button><button type="button" data-au="register" class="${reg?'on':''}">Daftar</button></div>
    <label>Nama pengguna<input name="u" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="24" placeholder="contoh: raim_fans"></label>
    <label>Kata sandi<input name="p" type="password" autocomplete="${reg?'new-password':'current-password'}" maxlength="100" placeholder="${reg?'minimal 6 karakter':'kata sandi Anda'}"></label>
    ${reg&&needInvite?'<label>Kode undangan<input name="c" autocomplete="off" maxlength="60"></label>':''}
    <p class="au-err" role="alert"></p>
    <button class="btn au-go" type="submit">${ic(reg?'user':'cloud')}${reg?'Buat akun':'Masuk'}</button>
    ${inModal?'<button type="button" class="linkbtn" data-au-skip>Lanjut tanpa akun</button>':''}
  </form>`;
}
function bindAuth(box,inModal,onDone){
  box.onclick=e=>{
    const sso=e.target.closest('[data-sso]');if(sso)return startSSO(sso.dataset.sso);
    const t=e.target.closest('[data-au]');if(!t||t.classList.contains('on'))return;
    const u=box.querySelector('[name=u]').value;
    box.innerHTML=authHTML(t.dataset.au,inModal);
    const f=box.querySelector('form');f.elements.u.value=u;f.elements[u?'p':'u'].focus();
  };
  box.onsubmit=async e=>{
    e.preventDefault();
    const f=e.target,mode=f.dataset.mode,u=f.elements.u.value.trim(),p=f.elements.p.value;
    const err=f.querySelector('.au-err'),btn=f.querySelector('.au-go');err.textContent='';
    if(!u||!p)return err.textContent='Isi nama pengguna dan kata sandi.';
    if(mode==='register'){
      if(!/^[A-Za-z0-9._-]{3,24}$/.test(u))return err.textContent='Nama pengguna 3-24 karakter: huruf, angka, titik, garis bawah, atau strip.';
      if(p.length<6)return err.textContent='Kata sandi minimal 6 karakter.';
    }
    btn.disabled=true;btn.classList.add('busy');
    try{
      const r=await apiReq('POST','auth/'+mode,{username:u,password:p,code:f.elements.c?f.elements.c.value.trim():''});
      await afterAuth(r.user);store(K_ASKED,1);
      toast(mode==='register'?'Akun dibuat. Data Anda mulai tersimpan di server.':'Masuk sebagai '+(r.user.display||r.user.name));
      onDone&&onDone();
    }catch(ex){err.textContent=ex.message;btn.disabled=false;btn.classList.remove('busy')}
  };
}
function promptLogin(){
  if(me||load_(K_ASKED,0)||$('#modal').classList.contains('open'))return;
  store(K_ASKED,1);
  openModal(`<div class="mlogo"><img src="img/logo.svg" alt="" width="44" height="47"><div><h3>Masuk ke LURA</h3><small>Simpan playlist dan favorit di server, supaya tidak hilang saat data penjelajah dihapus.</small></div></div><div id="auBoxM">${authHTML('login',true)}</div>`,
    e=>{if(e.target.closest('[data-au-skip]'))closeModal()});
  bindAuth($('#auBoxM'),true,()=>{closeModal();if(/^#\/account/.test(location.hash))route()});
}

/* ---------- jendela kecil (ubah nama, kata sandi, konfirmasi) ---------- */
function formModal(title,body,okLabel,onSubmit,{danger=false,note=''}={}){
  openModal(`<h3>${esc(title)}</h3>${note?`<small>${note}</small>`:''}<form class="au" id="mForm" novalidate style="margin-top:12px">${body}<p class="au-err" role="alert"></p><div class="mact"><button type="button" class="btn alt sm" data-m="no">Batal</button><button type="submit" class="btn sm${danger?' danger':''}">${esc(okLabel)}</button></div></form>`,
    e=>{if(e.target.closest('[data-m=no]'))closeModal()});
  const f=$('#mForm');
  f.onsubmit=async e=>{
    e.preventDefault();const err=f.querySelector('.au-err'),btn=f.querySelector('[type=submit]');err.textContent='';
    btn.disabled=true;
    try{await onSubmit(f.elements);closeModal()}catch(ex){err.textContent=ex.message;btn.disabled=false}
  };
  const first=f.querySelector('input');first&&setTimeout(()=>{first.focus();first.select&&first.select()},50);
}
const field=(name,label,attrs='')=>`<label>${label}<input name="${name}" ${attrs}></label>`;

/* ---------- halaman Akun ---------- */
function accNote(){ // pengingat kecil di halaman Playlist untuk yang belum masuk
  if(me||!bootDone)return '';
  return `<a class="accnote" href="#/account">${ic('cloud')}<span>Playlist ini hanya ada di browser. Masuk agar tidak hilang saat data penjelajah dihapus.</span></a>`;
}
const row=(icon,title,sub,btn='',cls='')=>`<div class="srow ${cls}">${ic(icon)}<div class="tx"><b>${title}</b><small>${sub}</small></div>${btn}</div>`;
const rbtn=(act,label,extra='')=>`<button class="btn alt sm" data-acc="${act}" ${extra}>${label}</button>`;

async function viewAccount(){
  setNav('acc');
  if(!bootDone){main.innerHTML=skeleton(3);return}
  if(!me){
    main.innerHTML=`<div class="acc"><img class="acc-logo" src="img/logo.svg" alt="" width="56" height="60">
      <h1>Simpan musik Anda di akun LURA</h1>
      <p>Sekarang playlist dan favorit hanya ada di browser ini. Kalau data penjelajah terhapus, semuanya ikut hilang. Dengan akun, datanya tersimpan di server dan bisa dipulihkan dengan sekali masuk.</p>
      <div class="au-box" id="auBox">${authHTML('login',false)}</div><small class="ver">LURA versi 5</small></div>`;
    bindAuth($('#auBox'),false,()=>route());return;
  }
  main.innerHTML=skeleton(3);
  let info;
  try{info=await apiReq('GET','account')}catch(e){return main.innerHTML=`<p class="msg">Gagal memuat akun: ${esc(e.message)}</p>`}
  if(!/^#\/account/.test(location.hash)||!me)return;
  me={...me,...info.user};paintAcc();
  const idOf=p=>info.identities.find(i=>i.provider===p);
  const linkRow=p=>{const i=idOf(p);return row(null,PROV_LABEL[p],i?('Terhubung'+(i.email?' · '+esc(i.email):i.label?' · '+esc(i.label):'')):'Belum terhubung',
    i?rbtn('unlink','Putuskan',`data-p="${p}"`):rbtn('link','Hubungkan',`data-p="${p}"`),'brandrow').replace('<svg class="i "><use href="#i-null"/></svg>',brand(p))};
  const nTr=pls.reduce((n,p)=>n+p.tracks.length,0);
  const since=new Date(info.created*1000).toLocaleDateString('id-ID',{month:'long',year:'numeric'});
  main.innerHTML=`<div class="acc wide">
    <div class="acc-top"><div id="avWrap"></div><div class="who"><h1>${esc(me.display)}</h1><small>@${esc(me.name)} · bergabung ${esc(since)}</small><small id="accStatus">${statusText()}</small></div></div>

    <h2 class="sh">Profil</h2>
    <div class="set">
      ${row('user','Nama tampilan',esc(me.display),rbtn('rename','Ubah'))}
      ${row('key','Nama pengguna','@'+esc(me.name)+' · dipakai untuk masuk dengan kata sandi')}
    </div>

    <h2 class="sh">Akun Google</h2>
    <div class="set">${linkRow('google')}</div>

    <h2 class="sh">Keamanan</h2>
    <div class="set">
      ${row('key','Kata sandi',info.hasPassword?'Sudah diatur':'Belum diatur. Saat ini masuk lewat Google saja',rbtn('pass',info.hasPassword?'Ubah':'Atur'))}
      ${row('shield','Keluar dari semua perangkat','Semua HP/komputer lain harus masuk lagi',rbtn('all','Keluarkan'))}
    </div>

    <h2 class="sh">Data</h2>
    <div class="set">
      ${row('cloud','Simpan sekarang',`${pls.length} playlist, ${favs.length} favorit, ${nTr} lagu`,rbtn('sync','Simpan'))}
      ${row('download','Unduh cadangan','Simpan playlist & favorit ke file JSON',rbtn('export','Unduh'))}
      ${row('upload','Pulihkan dari cadangan','Gabungkan file JSON LURA ke akun ini',rbtn('import','Pilih file')+'<input type="file" id="bkFile" accept=".json,application/json" hidden>')}
    </div>

    <h2 class="sh">Sesi</h2>
    <div class="set">
      ${row('swap','Ganti akun','Keluar lalu masuk dengan akun lain',rbtn('switch','Ganti'))}
      ${row('logout','Keluar','Data tetap aman di server',rbtn('out','Keluar'))}
    </div>

    <h2 class="sh">Zona berbahaya</h2>
    <div class="set">${row('trash','Hapus akun','Menghapus akun beserta semua playlist dan favoritnya dari server',rbtn('del','Hapus','data-danger="1"'),'danger')}</div>
  <small class="ver">LURA versi 5</small></div>`;
  const wrap=$('#avWrap'),initial=esc(me.display.slice(0,1).toUpperCase());
  wrap.innerHTML=`<div class="av">${initial}</div>`;
  if(me.avatar){const im=new Image();im.className='av';im.referrerPolicy='no-referrer';im.alt='';im.onload=()=>wrap.replaceChildren(im);im.src=me.avatar}
  $('#bkFile').onchange=e=>{const f=e.target.files[0];if(f)importBackup(f);e.target.value=''};
  $('.acc').onclick=e=>{const b=e.target.closest('[data-acc]');if(b)accAction(b.dataset.acc,b.dataset.p,info)};
}

function accAction(act,p,info){
  if(act==='sync'){store(K_DIRTY,1);pushNow().then(ok=>toast(ok?'Tersimpan di server':'Gagal menyimpan, akan dicoba lagi'))}
  else if(act==='export')exportBackup();
  else if(act==='import')$('#bkFile').click();
  else if(act==='link')startSSO(p,'link');
  else if(act==='rename')formModal('Ubah nama tampilan',field('display','Nama',`maxlength="40" value="${esc(me.display)}" autocomplete="nickname"`),'Simpan',async f=>{
    const r=await apiReq('POST','account/profile',{display:f.display.value});
    me={...me,...r.user};paintAcc();toast('Nama diperbarui');route();
  });
  else if(act==='pass')formModal(info.hasPassword?'Ubah kata sandi':'Atur kata sandi',
    (info.hasPassword?field('cur','Kata sandi saat ini','type="password" autocomplete="current-password"'):'')+field('nw','Kata sandi baru','type="password" minlength="6" maxlength="100" autocomplete="new-password" placeholder="minimal 6 karakter"')+field('nw2','Ulangi kata sandi baru','type="password" maxlength="100" autocomplete="new-password"'),'Simpan',async f=>{
      if(f.nw.value!==f.nw2.value)throw new Error('Kata sandi baru tidak sama.');
      await apiReq('POST','account/password',{current:f.cur?f.cur.value:'',new:f.nw.value});
      toast('Kata sandi disimpan');route();
    },{note:info.hasPassword?'':'Dengan kata sandi, Anda juga bisa masuk memakai nama pengguna <b>@'+esc(me.name)+'</b>.'});
  else if(act==='unlink')formModal('Putuskan '+PROV_LABEL[p]+'?','','Putuskan',async()=>{
    await apiReq('POST','account/unlink',{provider:p});toast(PROV_LABEL[p]+' diputuskan');route();
  },{note:'Anda tidak bisa lagi masuk lewat '+PROV_LABEL[p]+' setelah ini.',danger:true});
  else if(act==='all')formModal('Keluar dari semua perangkat?','','Keluarkan',async()=>{
    await apiReq('POST','account/signout-all',{});toast('Perangkat lain sudah dikeluarkan');
  },{note:'Perangkat ini tetap masuk.'});
  else if(act==='switch')formModal('Ganti akun?','','Ganti akun',async()=>{closeModal();await doLogout(true)},{note:'Anda akan keluar dulu. Playlist akun ini tetap aman di server.'});
  else if(act==='out')formModal('Keluar dari akun?','','Keluar',async()=>{closeModal();await doLogout()},{note:'Playlist dan favorit tetap aman di server. Salinan di perangkat ini dibersihkan.'});
  else if(act==='del')formModal('Hapus akun selamanya?',field('cf','Ketik nama pengguna Anda untuk konfirmasi',`placeholder="${esc(me.name)}" autocomplete="off" autocapitalize="none"`),'Hapus akun',async f=>{
    await apiReq('POST','account/delete',{confirm:f.cf.value});
    wipeLocal();me=null;setState('off');toast('Akun dihapus');location.hash==='#/account'?route():location.hash='#/account';
  },{danger:true,note:'Semua playlist dan favorit di server ikut terhapus. Tidak bisa dibatalkan.'});
}

function exportBackup(){
  const blob=new Blob([JSON.stringify({app:'LURA',exported:new Date().toISOString(),...snapshot()},null,1)],{type:'application/json'});
  const a=document.createElement('a');a.href=URL.createObjectURL(blob);
  a.download='lura-cadangan-'+new Date().toISOString().slice(0,10)+'.json';
  document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),4000);
}
async function importBackup(file){
  try{
    const j=JSON.parse(await file.text());
    const okT=t=>t&&typeof t.videoId==='string';
    const fv=(Array.isArray(j.favs)?j.favs:[]).filter(okT);
    const pl=(Array.isArray(j.pls)?j.pls:[]).filter(p=>p&&typeof p.id==='string'&&Array.isArray(p.tracks)).map(p=>({id:p.id,name:String(p.name||'Playlist'),tracks:p.tracks.filter(okT)}));
    if(!fv.length&&!pl.length)return toast('File itu tidak berisi playlist atau favorit LURA.');
    applyData(mergeData({favs:fv,pls:pl},snapshot()));userChanged();
    toast(`Dipulihkan: ${pl.length} playlist, ${fv.length} favorit`);route();
  }catch(e){toast('File cadangan tidak bisa dibaca.')}
}
function wipeLocal(){[ 'lura_fav','lura_pl',K_DIRTY,K_OWNER,K_SREV ].forEach(k=>{try{localStorage.removeItem(k)}catch(e){}});favs=[];pls=[];paintFav()}
async function doLogout(thenLogin=false){
  if(!await flushNow())return toast('Perubahan terakhir belum tersimpan ke server. Coba lagi sebentar lagi.');
  try{await apiReq('POST','auth/logout',{})}catch(e){}
  wipeLocal();me=null;setState('off');
  if(location.hash==='#/account')route();else location.hash='#/account';
  if(thenLogin){store(K_ASKED,0);setTimeout(promptLogin,350)}
  else toast('Sudah keluar. Data akun tetap aman di server.');
}

/* ---------- mulai ---------- */
(async()=>{
  const q=new URLSearchParams(location.search),back={kind:q.get('auth'),msg:q.get('msg')};
  if(back.kind){history.replaceState(history.state,'',location.pathname+location.hash);if(back.kind==='ok')store(K_ASKED,1)}
  try{
    const r=await apiReq('GET','auth/me');needInvite=!!r.invite;provs=r.providers||{};
    if(r.user){me=r.user;setState('saving');await syncStart()}
  }catch(e){if(me)setState('error')}
  bootDone=true;paintAcc();
  if(/^#\/(account|library)/.test(location.hash))route();
  if(back.kind&&back.msg)setTimeout(()=>toast(back.msg),window.splashDone?900:0);
  await (window.splashDone||Promise.resolve());
  setTimeout(promptLogin,250);
})();
