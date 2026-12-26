const vertex = `
attribute vec3 position;
attribute vec2 grain;
uniform vec4 basis;
uniform vec4 viewport;
uniform vec3 ink, companion;
uniform float reflection, swell;
uniform vec3 waves[12];
uniform int count;
varying vec4 color;
void main() {
  vec2 displacement=vec2(0.);
  float lift=0.;
  for(int i=0;i<12;i++){
    if(i>=count)break;
    vec3 wave=waves[i];
    vec2 delta=position.xy-wave.xy;
    float dist=length(delta);
    float age=wave.z;
    float offset=(dist-.025-.38*age)/.15;
    float envelope=max(0.,1.-offset*offset);
    float crest=.077*smoothstep(0.,.09,age)*(1.-age)*(1.-age)*envelope*envelope;
    displacement+=crest*delta/max(dist,.0001);
    float lag=max(0.,age-max(0.,dist-.025)/.44);
    lift+=.10*sin(15.*lag)*exp(-5.5*lag)*max(0.,1.-dist/.44)*(1.-age)*(1.-age);
  }
  float edge=clamp((dot(position.xy,position.xy)-.52)/.48,0.,1.);
  float surfaceWave=(.006+.024*edge*edge)*sin(4.*position.x+2.8*position.y+swell)*cos(2.4*position.y-swell*.67);
  vec3 p=position+vec3(displacement/max(1.,length(displacement)/.095),surfaceWave+clamp(lift,-.085,.085));
  float zy=basis.y*p.y+basis.x*p.z;
  float depth=-basis.w*p.x+basis.z*zy;
  float scale=4.8/(4.8-depth);
  vec2 plane=vec2(basis.z*p.x+basis.w*zy,basis.x*p.y-basis.y*p.z)*scale;
  float band=dot(plane,vec2(.74,.45))-reflection;
  float light=clamp(grain.y*.66+depth*.25+exp(-band*band/.043)*.24+lift*2.,0.,1.);
  float blend=smoothstep(-.72,.72,dot(plane,vec2(.76,-.48)));
  color=vec4(mix(ink,companion,blend),.09+.43*light);
  vec2 screen=mat2(.978031,-.20846,.20846,.978031)*plane*viewport.z;
  gl_Position=vec4(screen*vec2(2.,-2.)/viewport.xy,0.,1.);
  gl_PointSize=max(1.5,2.*clamp(viewport.z/300.,.45,1.3)*grain.x*scale*(.7+light*.5)*viewport.w+1.);
}`;
const fragment = `
precision mediump float;
varying vec4 color;
void main(){
  float r=2.*length(gl_PointCoord-.5);
  gl_FragColor=vec4(color.rgb,color.a*(1.-smoothstep(.40,1.,r)));
}`;

// Upload the wafer once. Frames send only orientation, viewport and recent ripples.
export function createWaferRenderer(canvas,particles) {
  const gl=canvas.getContext('webgl',{alpha:true,antialias:false,depth:false,stencil:false,powerPreference:'low-power'});
  if(!gl)return null;
  const program=gl.createProgram();
  for(const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]){
    const shader=gl.createShader(type);
    gl.shaderSource(shader,source);gl.compileShader(shader);gl.attachShader(program,shader);gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if(!gl.getProgramParameter(program,gl.LINK_STATUS)){gl.deleteProgram(program);return null;}
  gl.useProgram(program);
  const buffer=gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
  gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(particles.flatMap(p=>[p.x,p.y,p.z,p.size,p.tone])),gl.STATIC_DRAW);
  for(const [name,size,offset] of [['position',3,0],['grain',2,12]]){
    const index=gl.getAttribLocation(program,name);
    gl.enableVertexAttribArray(index);gl.vertexAttribPointer(index,size,gl.FLOAT,false,20,offset);
  }
  const u=Object.fromEntries(['basis','viewport','ink','companion','reflection','swell','waves[0]','count'].map(k=>[k,gl.getUniformLocation(program,k)]));
  gl.enable(gl.BLEND);gl.blendFuncSeparate(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA,gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
  const rippleData=new Float32Array(36);
  const rgb=value=>value.match(/[\d.]+/g).slice(0,3).map(n=>Number(n)/255);
  return {
    palette(a,b){gl.uniform3fv(u.ink,rgb(a));gl.uniform3fv(u.companion,rgb(b));},
    draw(b,width,height,radius,dpr,reflection,swell,waves,now,life){
      gl.viewport(0,0,canvas.width,canvas.height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform4f(u.basis,b.cx,b.sx,b.cy,b.sy);
      gl.uniform4f(u.viewport,width,height,radius,dpr);
      gl.uniform1f(u.reflection,reflection);gl.uniform1f(u.swell,swell);
      for(let i=0;i<waves.length;i++){
        rippleData[3*i]=waves[i].x;rippleData[3*i+1]=waves[i].y;rippleData[3*i+2]=Math.max(0,(now-waves[i].time)/life);
      }
      gl.uniform3fv(u['waves[0]'],rippleData);gl.uniform1i(u.count,waves.length);
      gl.drawArrays(gl.POINTS,0,particles.length);
    },
    close(){gl.deleteBuffer(buffer);gl.deleteProgram(program);gl.getExtension('WEBGL_lose_context')?.loseContext();}
  };
}
