import {dshDom} from './dsh-dom.mjs';
import {createWaferRenderer} from './wafer-renderer.js';

const TAU = Math.PI * 2;
const distanceToCamera = 4.8;
const waveLifetime = 1550;
const roll = -.21;
const cosRoll = Math.cos(roll), sinRoll = Math.sin(roll);

// Repeatable grain keeps individual dies recognizable throughout the rotation.
function sampleWafer() {
  const points = [];
  let seed = 43107;
  const grain = () => ((seed = (Math.imul(seed,1664525) + 1013904223) >>> 0) / 4294967296);
  for (let row=-8; row<=8; row++) for (let col=-8; col<=8; col++) {
    const die = grain();
    for (let v=0; v<5; v++) for (let u=0; u<5; u++) {
      const x=col*.125+(u-2)*.020, y=row*.125+(v-2)*.020;
      const r=Math.hypot(x,y);
      if (r>.988 || Math.hypot(x,y-1)<.052) continue;
      const pad = u===0 && v===0;
      const edge=Math.max(0,(r-.72)/.28);
      const z=.009+(.004+.012*edge)*(grain()-.5)+.006*Math.sin(col*.6+row*.8);
      points.push({x,y,z, size:(pad?1.65:.72)+grain()*.64, tone:.22+die*.38+grain()*.18+(pad?.20:0)});
    }
  }
  // A narrow bevel with staggered grains, feathered toward the outer edge.
  for (let i=0; i<480; i++) {
    const theta=TAU*(i+grain()*.65)/480;
    const bevel=grain(), radial=.977+.022*bevel;
    const x=Math.cos(theta)*radial, y=Math.sin(theta)*radial;
    const notch=y>0 ? .033*Math.exp(-(x*x)/.0012) : 0;
    points.push({x,y:y-notch,z:.009-.03*bevel+.026*(grain()-.5),size:.48+grain()*.75,tone:(.86-.48*bevel)*(.65+grain()*.35)});
  }
  return points;
}
let particles;

// Basis vectors of the wafer after rotation around perpendicular X and Y axes.
function orientation(time) {
  const pitch=.58+time*.000033, yaw=-.32+time*.000022;
  return {cx:Math.cos(pitch),sx:Math.sin(pitch),cy:Math.cos(yaw),sy:Math.sin(yaw)};
}

// Each surface owns its own canvas. A failed or lost WebGL context must
// be replaced before asking Chromium for a 2D context.
export function mountWafer(host, className, startedAt) {
  const transparency=matchMedia('(prefers-reduced-transparency: reduce)');
  let canvas,stop;
  const clear=()=>{
    stop?.();
    stop=null;
    canvas?.remove();
    canvas=null;
  };
  const show=(software=false)=>{
    clear();
    if(transparency.matches)return;
    particles ??= sampleWafer();
    canvas=document.createElement('canvas');
    canvas.className=className;
    canvas.setAttribute('aria-hidden','true');
    host.appendChild(canvas);
    try {
      const gpu=software?null:createWaferRenderer(canvas,particles);
      if(gpu || software)stop=animateWafer(host,canvas,gpu,()=>show(true),startedAt);
    } catch {
      // Decorative graphics must never block the progress bar or composer.
    }
    if(!stop){
      if(software)clear();
      else show(true);
    }
  };
  const sync=()=>show();
  transparency.addEventListener('change',sync);
  show();
  return ()=>{
    transparency.removeEventListener('change',sync);
    clear();
  };
}

function animateWafer(host,canvas,gpu,lost,startedAt) {
  const ctx=gpu?null:canvas.getContext('2d');
  if(!gpu && !ctx)return null;
  canvas.dataset.renderer=gpu?'webgl':'canvas';
  if(gpu) canvas.addEventListener('webglcontextlost',lost);
  const motion=matchMedia('(prefers-reduced-motion: reduce)');
  let width=0,height=0,radius=1,dpr=1,frame=0,last=0,visible=false,disposed=false;
  let elapsed=motion.matches || !startedAt ? 0 : Math.max(0,Date.now()-startedAt)*.72;
  let tint='',companion='',lastSample=null;
  // Settle after the opening animation. Pointer input wakes the canvas
  // until the last ripple has faded, without scheduling frames while idle.
  let animateUntil=performance.now()+3000;
  const waves=[];
  function publishWaves(){
    if(canvas.dataset.waves!==String(waves.length))canvas.dataset.waves=String(waves.length);
  }
  function disturb(x,y,now) {
    if (!visible || motion.matches) return false;
    const {cx,sx,cy,sy}=orientation(elapsed);
    const dx=(x-width/2)/radius, dy=(y-height/2)/radius;
    const u=(cosRoll*dx+sinRoll*dy)/distanceToCamera, v=(-sinRoll*dx+cosRoll*dy)/distanceToCamera;
    // Invert the perspective projection onto the wafer plane. Near edge-on,
    // the silhouette covers too few pixels for a stable surface intersection.
    const a=cy-u*sy, b=sx*(sy+u*cy), c=-v*sy, d=cx+v*cy*sx;
    const det=a*d-b*c;
    if (Math.abs(det)<.025) return false;
    const px=distanceToCamera*(d*u-b*v)/det, py=distanceToCamera*(a*v-c*u)/det;
    if (px*px+py*py>1 || (lastSample && (now-lastSample.time<48 || Math.hypot(x-lastSample.x,y-lastSample.y)<4))) return false;
    if (!frame) {last=0;frame=requestAnimationFrame(animate);}
    animateUntil=Math.max(animateUntil,now+waveLifetime);
    lastSample={x,y,time:now};
    waves.push({x:px,y:py,time:now});
    if (waves.length>12) waves.shift();
    publishWaves();
    return true;
  }
  function draw(now) {
    const basis=orientation(elapsed);
    const reflection=.49*Math.sin(elapsed*.000027);
    const swell=elapsed*.00049;
    while (waves.length && now-waves[0].time>=waveLifetime) waves.shift();
    publishWaves();
    if(gpu){gpu.draw(basis,width,height,radius,dpr,reflection,swell,waves,now,waveLifetime);return;}
    const {cx,sx,cy,sy}=basis;
    ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,width,height);
    ctx.translate(width/2,height/2);ctx.rotate(roll);
    const fronts=waves.map(wave=>{
      const age=(now-wave.time)/waveLifetime;
      return {...wave,age,front:.025+.38*age,strength:.077*Math.min(1,age/.09)**2*(1-age)**2};
    });
    const buckets=Array.from({length:12},()=>new Path2D());
    for (const point of particles) {
      let dx=0,dy=0,lift=0;
      for (const wave of fronts) {
        const vx=point.x-wave.x,vy=point.y-wave.y;
        if (Math.abs(vx)>wave.front+.15 || Math.abs(vy)>wave.front+.15) continue;
        const dist=Math.hypot(vx,vy), offset=(dist-wave.front)/.15;
        // The surface keeps a damped vertical impulse after the radial crest passes.
        const lag=wave.age-Math.max(0,dist-.025)/.44;
        if(lag>0 && dist<.44)lift+=.10*Math.sin(15*lag)*Math.exp(-5.5*lag)*(1-dist/.44)*(1-wave.age)**2;
        if (Math.abs(offset)>=1 || dist<.0001) continue;
        const crest=wave.strength*(1-offset*offset)**2;
        dx+=crest*vx/dist;dy+=crest*vy/dist;
      }
      const limit=Math.max(1,Math.hypot(dx,dy)/.095);
      const x=point.x+dx/limit, y=point.y+dy/limit;
      const edge=Math.max(0,Math.min(1,(point.x*point.x+point.y*point.y-.52)/.48));
      const surfaceWave=(.006+.024*edge*edge)*Math.sin(4*point.x+2.8*point.y+swell)*Math.cos(2.4*point.y-swell*.67);
      const z=point.z+surfaceWave+Math.max(-.085,Math.min(lift,.085));
      const zy=sx*y+cx*z, depth=-sy*x+cy*zy;
      const scale=distanceToCamera/(distanceToCamera-depth);
      const px=radius*scale*(cy*x+sy*zy), py=radius*scale*(cx*y-sx*z);
      // A broad moving reflection brings out die boundaries without flashing.
      const band=px/radius*.74+py/radius*.45-reflection;
      const sheen=Math.exp(-band*band/.043);
      const light=Math.max(0,Math.min(1,point.tone*.66+depth*.25+sheen*.24+lift*2));
      const size=Math.max(.45,Math.min(1.3,radius/300))*point.size*scale*(.70+light*.50);
      const path=buckets[Math.round(light*11)];
      path.moveTo(px+size,py);path.arc(px,py,size,0,TAU);
    }
    const gradient=ctx.createLinearGradient(-radius*.7,radius*.4,radius*.7,-radius*.4);
    gradient.addColorStop(0,tint);gradient.addColorStop(1,companion);ctx.fillStyle=gradient;
    buckets.forEach((path,index)=>{ctx.globalAlpha= .09+.43*index/11;ctx.fill(path);});
    ctx.globalAlpha=1;
  }
  function animate(now) {
    if (disposed) return;
    if (now-last >= (gpu ? 15 : 32)) {
      const typing = document.activeElement?.closest(dshDom.composerCard);
      elapsed+=last ? (now-last)*(typing ? .18 : .72) : 0;last=now;draw(now);
    }
    frame=now<animateUntil || waves.length ? requestAnimationFrame(animate) : 0;
  }
  function sync() {
    if (disposed) return;
    cancelAnimationFrame(frame);frame=0;last=0;
    if (motion.matches) {waves.length=0;lastSample=null;publishWaves();}
    if (!visible || document.hidden || !width || !height) return;
    const style=getComputedStyle(canvas);
    tint=style.color;companion=style.borderTopColor;
    gpu?.palette(tint,companion);
    draw(performance.now());
    if (!motion.matches) frame=requestAnimationFrame(animate);
  }
  function resize() {
    width=canvas.clientWidth;height=canvas.clientHeight;dpr=Math.min(devicePixelRatio||1,2);
    radius=Math.max(1,Math.min(width*.39,height*.37,370));
    canvas.width=Math.round(width*dpr);canvas.height=Math.round(height*dpr);sync();
  }
  function move(event) {
    if (event.pointerType==='touch') return;
    const rect=canvas.getBoundingClientRect();
    disturb(event.clientX-rect.left,event.clientY-rect.top,performance.now());
  }
  function leave(){lastSample=null;}
  function preview(event) {
    if (event.detail.state==='hover') disturb(event.detail.x*width,event.detail.y*height,performance.now());
    else {waves.length=0;leave();publishWaves();}
    event.detail.waves=waves.length;
  }
  const size=new ResizeObserver(resize);size.observe(canvas);
  const visibility=new IntersectionObserver(([entry])=>{visible=entry.isIntersecting;sync();});visibility.observe(canvas);
  const colors=new MutationObserver(()=>{const css=getComputedStyle(canvas);if(css.color!==tint || css.borderTopColor!==companion)sync();});
  for(const el of [document.documentElement,document.body].filter(Boolean))colors.observe(el,{attributes:true,attributeFilter:['data-theme','data-eda-appearance','style','class','data-color-scheme','data-ds-dark-theme']});
  canvas.addEventListener('eda-wafer-preview',preview);
  motion.addEventListener('change',sync);document.addEventListener('visibilitychange',sync);
  host.addEventListener('pointermove',move,{passive:true});host.addEventListener('pointerleave',leave);
  return ()=>{disposed=true;canvas.removeEventListener('webglcontextlost',lost);gpu?.close();cancelAnimationFrame(frame);size.disconnect();visibility.disconnect();colors.disconnect();
    motion.removeEventListener('change',sync);document.removeEventListener('visibilitychange',sync);
    canvas.removeEventListener('eda-wafer-preview',preview);
    host.removeEventListener('pointermove',move);host.removeEventListener('pointerleave',leave);};
}
