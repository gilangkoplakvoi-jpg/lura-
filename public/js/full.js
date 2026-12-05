/* LURA - layar pemutar penuh (seperti YouTube Music): buka otomatis di HP, bisa diperkecil jadi mini bar */
const fullEl=$('#full');
const isFull=()=>document.body.classList.contains('full-open');
function openFull(){
  if(isFull()||qi<0)return;
  document.body.classList.add('full-open');
  history.pushState({lura:'full'},'');                 // tombol Kembali Android memperkecil pemutar
  if(videoMode)setTimeout(positionVideo,50);
}
function hideFull(){
  if(!isFull())return;
  document.body.classList.remove('full-open');
  closePanel();
  if(videoMode)setVideoMode(false);                     // video disembunyikan, suara tetap jalan
  fullEl.style.transform='';fullEl.style.transition='';
}
function closeFull(){
  if(!isFull())return;
  if(history.state&&history.state.lura==='full')history.back();else hideFull();
}
addEventListener('popstate',()=>{if(isFull())hideFull()});
$('#fClose').onclick=closeFull;
$('#np').addEventListener('click',e=>{if(!e.target.closest('button'))openFull()});
addEventListener('resize',()=>{if(isFull()&&videoMode)positionVideo()});

/* geser ke bawah pada area atas/cover untuk memperkecil */
let sy=null,dy=0;
fullEl.addEventListener('touchstart',e=>{
  sy=e.target.closest('.fswipe')&&!panelMode?e.touches[0].clientY:null;dy=0;
},{passive:true});
fullEl.addEventListener('touchmove',e=>{
  if(sy===null)return;
  dy=Math.max(0,e.touches[0].clientY-sy);
  fullEl.style.transition='none';fullEl.style.transform=`translateY(${dy}px)`;
},{passive:true});
fullEl.addEventListener('touchend',()=>{
  if(sy===null)return;
  fullEl.style.transition='';fullEl.style.transform='';
  if(dy>110)closeFull();
  sy=null;dy=0;
});
