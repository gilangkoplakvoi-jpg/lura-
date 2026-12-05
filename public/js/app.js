/* Inisialisasi aplikasi LURA */
/* indeks riwayat: tombol Kembali tahu apakah masih ada halaman LURA sebelumnya */
let navIdx=(history.state&&typeof history.state.idx==='number')?history.state.idx:0;
history.replaceState({...(history.state||{}),idx:navIdx},'');
addEventListener('hashchange',()=>{
  const s=history.state;
  if(s&&typeof s.idx==='number')navIdx=s.idx;
  else{navIdx++;history.replaceState({...(s||{}),idx:navIdx},'')}
});
addEventListener('hashchange',route);
setShuffle(false);
setRepeat(0);
$('#vol').style.setProperty('--p','80%');
paintSrc();
paintNext();

/* Efek riak (ripple) saat tombol ditekan */
document.addEventListener('pointerdown',e=>{
  const el=e.target.closest('.btn,.ib,.chip,nav a,.pitem');if(!el)return;
  const r=el.getBoundingClientRect(),d=Math.max(r.width,r.height)*2;
  const s=document.createElement('span');s.className='rip';
  s.style.cssText=`width:${d}px;height:${d}px;left:${e.clientX-r.left-d/2}px;top:${e.clientY-r.top-d/2}px`;
  el.appendChild(s);setTimeout(()=>s.remove(),600);
});

/* Navigasi gelembung: sembunyi saat scroll turun, muncul saat scroll naik */
const navEl=document.querySelector('nav');let lastY=0;
main.addEventListener('scroll',()=>{
  const y=main.scrollTop,d=y-lastY;
  if(Math.abs(d)<8)return;
  navEl.classList.toggle('hide',d>0&&y>60);
  lastY=y;
},{passive:true});
addEventListener('hashchange',()=>{navEl.classList.remove('hide');main.scrollTop=0;lastY=0});
route();
