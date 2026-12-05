/* LURA - inti: helper, data pengguna (favorit & playlist), modal */
const $ = s => document.querySelector(s);
const $$ = s => document.querySelectorAll(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ic = (n, c='') => `<svg class="i ${c}"><use href="#i-${n}"/></svg>`;
async function api(p){const r=await fetch('/api/'+p);const j=await r.json();if(!r.ok)throw new Error(j.error||r.status);return j}
async function apiPost(p,b){const r=await fetch('/api/'+p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});const j=await r.json();if(!r.ok)throw new Error(j.error||r.status);return j}
const thumbOf = o => {const t=o&&(o.thumbnails||o.thumbnail);return Array.isArray(t)&&t.length?t[t.length-1].url:''};
const artistOf = o => Array.isArray(o.artists)?o.artists.map(a=>a&&a.name).filter(Boolean).join(', '):(typeof o.artist==='string'?o.artist:(o.author&&o.author.name||o.author||''));
const fmt = s => {s=Math.max(0,Math.floor(s||0));return Math.floor(s/60)+':'+String(s%60).padStart(2,'0')};
const tr = (o,fb) => ({videoId:o.videoId,title:o.title,artist:artistOf(o)||o.byline||'',thumb:thumbOf(o)||fb||'',dur:o.duration||o.length||'',vtype:o.videoType||''});
const store = (k,v) => {try{localStorage.setItem(k,JSON.stringify(v))}catch(e){}};
const load_ = (k,d) => {try{return JSON.parse(localStorage.getItem(k))??d}catch(e){return d}};
let toastT;
function toast(m){const t=$('#toast');t.textContent=m;t.classList.add('show');clearTimeout(toastT);toastT=setTimeout(()=>t.classList.remove('show'),Math.min(8000,1800+m.length*55))}

/* ---------- data pengguna: favorit & playlist (localStorage) ---------- */
let favs = load_('lura_fav', load_('fav', []));
let pls  = load_('lura_pl', []);
function userChanged(){if(window.onUserChanged)window.onUserChanged()}
const savePl = () => {store('lura_pl', pls);userChanged()};
const isFav = id => favs.some(t=>t.videoId===id);
function toggleFav(t){
  if(!t)return;
  favs = isFav(t.videoId)?favs.filter(x=>x.videoId!==t.videoId):[t,...favs];
  store('lura_fav',favs);userChanged();paintFav();
  if(isFav(t.videoId))popHeart(t.videoId);
}
function popHeart(id){
  const sel=[...document.querySelectorAll('.ib.fav')].filter(b=>b.dataset.v===id);
  if(queue[qi]&&queue[qi].videoId===id)sel.push($('#npFav'),$('#fFav'));
  sel.forEach(b=>{b.classList.remove('pop');void b.offsetWidth;b.classList.add('pop')});
}
function paintFav(){
  const t=queue[qi];$$('#npFav,#fFav').forEach(b=>b.classList.toggle('on',!!t&&isFav(t.videoId)));
  document.querySelectorAll('.ib.fav').forEach(b=>b.classList.toggle('on',isFav(b.dataset.v)));
}
function newPl(name,tracks=[]){
  const p={id:'p'+Date.now().toString(36)+Math.random().toString(36).slice(2,5),name:(name||'').trim()||'Playlist baru',tracks:tracks.filter(t=>t.videoId)};
  pls.unshift(p);savePl();return p;
}
function addTo(pid,t){
  const p=pls.find(x=>x.id===pid);if(!p||!t)return;
  if(p.tracks.some(x=>x.videoId===t.videoId))return toast('Lagu sudah ada di "'+p.name+'"');
  p.tracks.push(t);savePl();toast('Ditambahkan ke "'+p.name+'"');
}

/* ---------- modal ---------- */
function openModal(html,handler){
  const m=$('#modal');m.innerHTML=`<div class="box">${html}</div>`;m.classList.add('open');
  m.onclick=e=>{if(e.target===m)return closeModal();handler&&handler(e)};
}
function closeModal(){$('#modal').classList.remove('open')}
function askName(title,initial,cb){
  openModal(`<h3>${esc(title)}</h3><input id="mIn" maxlength="60" placeholder="Nama playlist" value="${esc(initial)}"><div class="mact"><button class="btn alt sm" data-m="no">Batal</button><button class="btn sm" data-m="ok">Simpan</button></div>`,e=>{
    const b=e.target.closest('[data-m]');if(!b)return;
    if(b.dataset.m==='ok'){const v=$('#mIn').value;closeModal();cb(v)}else closeModal();
  });
  const i=$('#mIn');setTimeout(()=>{i.focus();i.select()},30);
  i.onkeydown=e=>{if(e.key==='Enter'){const v=i.value;closeModal();cb(v)}};
}
function confirmBox(text,cb){
  openModal(`<h3>${esc(text)}</h3><div class="mact"><button class="btn alt sm" data-m="no">Batal</button><button class="btn sm" data-m="ok">Ya, hapus</button></div>`,e=>{
    const b=e.target.closest('[data-m]');if(!b)return;closeModal();if(b.dataset.m==='ok')cb();
  });
}
function pickPlaylist(t){
  if(!t)return;
  openModal(`<h3>Tambah ke playlist</h3>
    <div class="mrow"><input id="mIn" maxlength="60" placeholder="Nama playlist baru"><button class="btn sm" data-new="1">Buat</button></div>
    ${pls.length?pls.map(p=>`<button class="pitem" data-pid="${p.id}">${ic('music')}<span>${esc(p.name)}</span><small>${p.tracks.length} lagu</small></button>`).join(''):'<p class="msg" style="padding:8px 0">Belum ada playlist. Buat yang pertama di atas.</p>'}`,e=>{
    const n=e.target.closest('[data-new]');
    if(n){const p=newPl($('#mIn').value||'Playlist baru',[t]);closeModal();toast('Playlist "'+p.name+'" dibuat');return refreshIfLibrary()}
    const it=e.target.closest('[data-pid]');if(it){addTo(it.dataset.pid,t);closeModal();refreshIfLibrary()}
  });
  setTimeout(()=>$('#mIn')&&$('#mIn').focus(),30);
}
function refreshIfLibrary(){if(/^#\/(library|mypl)/.test(location.hash))route()}

