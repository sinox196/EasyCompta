// Drapeau vectoriel 3:2. La projection conserve la longueur du tissu entre les plis.
export function flagMotion(canvas, paused) {
  const texture = document.createElement('canvas');
  texture.width = 900;
  texture.height = 600;
  const t = texture.getContext('2d');
  const red = '#e70013';
  const disc = (x,r,color) => {
    t.fillStyle = color;
    t.beginPath();
    t.arc(x,300,r,0,2*Math.PI);
    t.fill();
  };
  t.fillStyle = red;
  t.fillRect(0,0,900,600);
  disc(450,150,'white');
  disc(450,112.5,red);
  disc(480,90,'white');
  t.fillStyle = red;
  t.beginPath();
  for (let i=0; i<10; i++) {
    const a = Math.PI+i*Math.PI/5, r = i%2 ? 25.78 : 67.5;
    t.lineTo(480+Math.cos(a)*r,300+Math.sin(a)*r);
  }
  t.closePath();
  t.fill();
  const c = canvas.getContext('2d');
  const W=canvas.width,H=canvas.height;
  const N = W>300 ? 300 : 90;
  let visible=false, frame, last=-Infinity;
  function render(time) {
    c.clearRect(0,0,W,H);
    const a = time*.0027;
    let x=2;
    for (let i=0;i<N;i++) {
      const u=i/N, p=7.8*u-a, q=15*u-1.45*a;
      const slope=.48*Math.cos(p)+.17*Math.cos(q);
      const dx=(W-5)/N*Math.sqrt(1-slope*slope);
      const y=H*(.084+u*(.072*Math.sin(p)+.016*Math.sin(q)+.02));
      const h=H*(.78+.022*Math.cos(p)*u);
      const left=Math.floor(x), width=Math.ceil(x+dx)-left;
      c.drawImage(texture,i*900/N,0,900/N,600,left,y,width,h);
      c.fillStyle=slope<0?'rgba(80,0,18,'+(-slope*.58)+')':'rgba(255,255,255,'+slope*.46+')';
      c.fillRect(left,y,width,h);
      x+=dx;
    }
  }
  function draw(time) {
    if (!visible || paused()) return;
    if (time-last>32) { render(time); last=time; }
    frame=requestAnimationFrame(draw);
  }
  function refresh() {
    cancelAnimationFrame(frame);
    if (visible && !paused()) frame=requestAnimationFrame(draw);
  }
  render(0);
  new IntersectionObserver(([entry]) => { visible=entry.isIntersecting; refresh(); }).observe(canvas);
  return refresh;
}
