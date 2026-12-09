const pages = [...document.querySelectorAll('.page')];
const navButtons = [...document.querySelectorAll('.nav')];
const titles = {overview:'Overview',battery:'Battery data',trends:'Battery trends',recovery:'Recovery control',traffic:'Bus traffic',diagnostics:'Diagnostics',wiring:'Wiring help'};
const $ = id => document.getElementById(id);
let latest = null;
let refreshTimer = null;
let refreshInFlight = null;
let activePage = 'overview';
let trendsLoadedAt = 0;
let selectedChartRange = 'day';
let chartRequest = null;
let telemetryIssue = '';
const renderedHtml = new Map();

function replaceHtml(id, html){
  if(renderedHtml.get(id)===html)return;
  $(id).innerHTML=html;
  renderedHtml.set(id,html);
}

function showPage(id, {focusHeading = false} = {}){
  if(!Object.hasOwn(titles, id))return;
  activePage = id;
  pages.forEach(page=>page.classList.toggle('active',page.id===id));
  navButtons.forEach(button=>{
    const current = button.dataset.page === id;
    button.classList.toggle('active',current);
    if(current)button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  });
  $('page-title').textContent=titles[id];
  navButtons.find(button=>button.dataset.page===id)?.scrollIntoView({block:'nearest',inline:'nearest'});
  window.scrollTo({top:0});
  if(focusHeading)$('page-title').focus({preventScroll:true});
  if(latest)renderPage(latest);
  if(id==='trends'&&Date.now()-trendsLoadedAt>300000)refreshTrends();
  if(id!=='trends' && chartRequest){
    chartRequest.abort();
    chartRequest = null;
    trendsLoadedAt = 0;
  }
}
navButtons.forEach(button=>button.addEventListener('click',()=>showPage(button.dataset.page)));
document.querySelectorAll('[data-go]').forEach(button=>button.addEventListener('click',()=>showPage(button.dataset.go,{focusHeading:true})));

const chartColors=['#d4af37','#6f8252','#c48622','#7d68a7','#4f8f9d','#c2645a','#5974a8','#9a704e','#799958','#b65e88','#3c8c78','#8f6db2','#aa7d28','#547b9e','#bb6551','#657247'];
const chartRangeLabels={day:'LAST 24 HOURS',week:'LAST 7 DAYS',month:'LAST 30 DAYS'};
const chartGeometry = host => {
  const width = Math.max(260, host.clientWidth);
  const left = 52;
  const right = width - 56;
  return {width,left,right,plotWidth:right-left};
};
function formatChartValue(value,unit){
  const digits=unit==='V'?3:unit==='kWh'?2:unit==='%'?0:0;
  return `${Number(value).toFixed(digits)} ${unit}`;
}
function chartDate(stamp,timeZone,range,detail=false){
  const options=detail
    ? {timeZone,year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false,timeZoneName:'short'}
    : range==='day'
      ? {timeZone,hour:'2-digit',minute:'2-digit',hour12:false}
      : {timeZone,month:'short',day:'numeric'};
  try{return new Intl.DateTimeFormat('en-GB',options).format(new Date(stamp));}
  catch(_error){delete options.timeZone;return new Intl.DateTimeFormat('en-GB',options).format(new Date(stamp));}
}
function lineChart(hostId,payload){
  const host=$(hostId), series=payload.series.filter(item=>item.points.length);
  if(!series.length){host.innerHTML='<div class="chart-empty">No recorder history is available yet. Live values are still updating.</div>';return;}
  const points=series.flatMap(item=>item.points), minX=Math.min(...points.map(p=>p[0])), maxX=Math.max(...points.map(p=>p[0]));
  const units=[...new Set(series.map(item=>item.unit))],scales={};
  units.forEach(unit=>{const values=series.filter(item=>item.unit===unit).flatMap(item=>item.points.map(p=>p[1]));let min=Math.min(...values),max=Math.max(...values);if(unit==='%'&&payload.chart==='charging'){min=0;max=100}else if(unit==='V'){const pad=Math.max(.006,(max-min)*.18);min=Math.floor((min-pad)*1000)/1000;max=Math.ceil((max+pad)*1000)/1000}else{min=Math.min(0,min);max=Math.max(1,max*1.08)}scales[unit]={min,max};});
  const {width,left,right,plotWidth}=chartGeometry(host);
  const x=value=>left+(value-minX)/Math.max(1,maxX-minX)*plotWidth;
  const y=(value,unit)=>24+(scales[unit].max-value)/Math.max(.0001,scales[unit].max-scales[unit].min)*236;
  const paths=series.map((item,index)=>`<path class="chart-line" stroke="${chartColors[index%chartColors.length]}" d="${item.points.map((point,i)=>`${i?'L':'M'}${x(point[0]).toFixed(1)},${y(point[1],item.unit).toFixed(1)}`).join(' ')}"/>`).join('');
  const primary=units[0],secondary=units[1],grid=[0,.25,.5,.75,1].map(step=>{const yy=24+step*236,value=scales[primary].max-step*(scales[primary].max-scales[primary].min),rightValue=secondary?scales[secondary].max-step*(scales[secondary].max-scales[secondary].min):null;return `<line x1="${left}" y1="${yy}" x2="${right}" y2="${yy}"/><text x="${left-5}" y="${yy+4}" text-anchor="end">${formatChartValue(value,primary)}</text>${secondary?`<text x="${right+5}" y="${yy+4}">${formatChartValue(rightValue,secondary)}</text>`:''}`}).join('');
  const ticks=minX===maxX?[0]:width<420?[0,.5,1]:[0,.25,.5,.75,1];
  const times=ticks.map(step=>{const xx=left+step*plotWidth,stamp=minX+step*(maxX-minX);return `<text x="${xx}" y="286" text-anchor="middle">${chartDate(stamp,payload.time_zone,payload.range)}</text>`}).join('');
  const legend=series.map((item,index)=>`<span><i style="--series:${chartColors[index%chartColors.length]}"></i>${item.name}</span>`).join('');
  host.innerHTML=`<div class="chart-legend">${legend}</div><div class="chart-canvas"><svg viewBox="0 0 ${width} 300" preserveAspectRatio="none" role="img" aria-label="${payload.chart} history"><g class="chart-grid-lines">${grid}${times}</g>${paths}<line class="chart-cursor" x1="0" x2="0" y1="24" y2="260" visibility="hidden"/></svg><div class="chart-tooltip"></div></div>`;
  attachChartPointer(host,series,minX,maxX,x,payload,{width,left,plotWidth});
}
function barChart(hostId,payload){
  const host=$(hostId),series=payload.series.filter(item=>item.points.length);
  if(!series.length){host.innerHTML='<div class="chart-empty">Daily energy totals will appear after recorder history accumulates.</div>';return;}
  const {width,left,right,plotWidth}=chartGeometry(host);
  const timestamps=[...new Set(series.flatMap(item=>item.points.map(p=>p[0])))].sort((a,b)=>a-b),max=Math.max(1,...series.flatMap(item=>item.points.map(p=>p[1]))),groupWidth=plotWidth/timestamps.length,barWidth=Math.min(26,groupWidth/(series.length+1));
  const bars=series.map((item,si)=>item.points.map(point=>{const di=timestamps.indexOf(point[0]),x=left+di*groupWidth+groupWidth/2+(si-(series.length-1)/2)*barWidth,y=260-point[1]/max*220;return `<rect x="${x-barWidth*.42}" y="${y}" width="${barWidth*.84}" height="${260-y}" rx="4" fill="${chartColors[si]}"><title>${chartDate(point[0],payload.time_zone,'week')} · ${item.name} · ${formatChartValue(point[1],item.unit)}</title></rect>`}).join('')).join('');
  const labelStep=Math.ceil(timestamps.length/(width<420?3:5));
  const labels=timestamps.map((stamp,index)=>index%labelStep===0?`<text x="${left+index*groupWidth+groupWidth/2}" y="286" text-anchor="middle">${chartDate(stamp,payload.time_zone,'week')}</text>`:'').join('');
  const grid=[0,.25,.5,.75,1].map(step=>{const y=260-step*220;return `<line x1="${left}" y1="${y}" x2="${right}" y2="${y}"/><text x="${left-5}" y="${y+4}" text-anchor="end">${(step*max).toFixed(1)} kWh</text>`}).join('');
  host.innerHTML=`<div class="chart-legend">${series.map((item,index)=>`<span><i style="--series:${chartColors[index]}"></i>${item.name}</span>`).join('')}</div><div class="chart-canvas"><svg viewBox="0 0 ${width} 300" preserveAspectRatio="none" role="img" aria-label="Daily charged and discharged energy"><g class="chart-grid-lines">${grid}${labels}</g>${bars}</svg></div>`;
}
function attachChartPointer(host,series,minX,maxX,xScale,payload,geometry){
  const canvas=host.querySelector('.chart-canvas'),svg=host.querySelector('svg'),cursor=host.querySelector('.chart-cursor'),tooltip=host.querySelector('.chart-tooltip');
  const inspect=event=>{const rect=svg.getBoundingClientRect(),pointer=(event.clientX-rect.left)*geometry.width/rect.width,ratio=Math.max(0,Math.min(1,(pointer-geometry.left)/geometry.plotWidth)),stamp=minX+ratio*(maxX-minX),values=series.map(item=>{const point=item.points.reduce((best,p)=>Math.abs(p[0]-stamp)<Math.abs(best[0]-stamp)?p:best,item.points[0]);return {...item,point};}),nearest=values[0].point[0],xx=xScale(nearest);cursor.setAttribute('x1',xx);cursor.setAttribute('x2',xx);cursor.setAttribute('visibility','visible');tooltip.innerHTML=`<b>${chartDate(nearest,payload.time_zone,payload.range,true)}</b>${values.map((item,index)=>`<span><i style="--series:${chartColors[index%chartColors.length]}"></i>${item.name}: <strong>${formatChartValue(item.point[1],item.unit)}</strong></span>`).join('')}`;tooltip.classList.add('visible');tooltip.style.left=`${Math.max(0,Math.min(rect.width-tooltip.offsetWidth,xx*rect.width/geometry.width))}px`;};
  canvas.addEventListener('pointermove',inspect);canvas.addEventListener('pointerdown',inspect);canvas.addEventListener('pointerleave',()=>{cursor.setAttribute('visibility','hidden');tooltip.classList.remove('visible')});
}
const historyCharts=['charging','pack_power','health','multi_day','battery1_cells','battery2_cells','battery3_cells'];
async function loadChart(name,range,signal){
  const status=$(`${name}-status`);
  const hostId=`${name}-chart`;
  try{
    const response=await fetch(`api/history?chart=${name}&range=${range}`,{signal,cache:'no-store'});
    if(!response.ok)throw new Error(`HTTP ${response.status}`);
    const data=await response.json();
    if(signal.aborted)return false;
    const renderer=name==='multi_day'?barChart:lineChart;
    renderer(hostId,data);
    const count=data.series.reduce((sum,item)=>sum+item.points.length,0);
    status.textContent=count?`${data.cached?'Cached · ':''}${count.toLocaleString()} points`:'No history';
    if(data.time_zone)$('chart-timezone').textContent=`Times shown in ${data.time_zone}`;
    return true;
  }catch{
    if(!signal.aborted){
      status.textContent='History unavailable';
      $(hostId).textContent='';
      const note=document.createElement('div');
      note.className='chart-empty';
      note.textContent='Home Assistant history is unavailable. Try refreshing the charts.';
      $(hostId).append(note);
    }
    return false;
  }finally{
    if(!signal.aborted)$(hostId).removeAttribute('aria-busy');
  }
}
async function refreshTrends(){
  chartRequest?.abort();
  const request=new AbortController();
  chartRequest=request;
  const range=selectedChartRange;
  $('chart-refresh').disabled=true;
  document.querySelectorAll('.chart-range-label').forEach(label=>{
    label.textContent=`${label.dataset.prefix||''}${chartRangeLabels[range]}`;
  });
  for(const name of historyCharts){
    $(`${name}-status`).textContent='Loading…';
    const host=$(`${name}-chart`);
    host.setAttribute('aria-busy','true');
    host.innerHTML='<div class="chart-empty">Loading recorder history…</div>';
  }
  let complete=true;
  for(let index=0; index<historyCharts.length; index+=2){
    if(request.signal.aborted)return;
    const batch=historyCharts.slice(index,index+2);
    const results=await Promise.all(batch.map(name=>loadChart(name,range,request.signal)));
    complete=complete&&results.every(Boolean);
  }
  if(chartRequest!==request)return;
  trendsLoadedAt=complete?Date.now():0;
  chartRequest=null;
  $('chart-refresh').disabled=false;
}

function value(readings,key,fallback='—'){
  const entry=readings[key];
  if(!entry||entry.value===null||entry.value===undefined)return fallback;
  return `${entry.value}${entry.unit?` ${entry.unit}`:''}`;
}
function numeric(readings,key){
  const raw=readings[key]?.value;
  if(raw===null||raw===undefined||raw==='')return null;
  const parsed=Number(raw);
  return Number.isFinite(parsed)?parsed:null;
}
function formatHours(hours){
  if(!Number.isFinite(hours))return null;
  if(hours<=0.05)return 'Now';
  const totalMinutes=Math.max(1,Math.round(hours*60));
  const days=Math.floor(totalMinutes/1440), remainder=totalMinutes%1440;
  const wholeHours=Math.floor(remainder/60), minutes=remainder%60;
  if(days)return `${days}d ${wholeHours}h`;
  if(wholeHours)return `${wholeHours}h ${minutes}m`;
  return `${minutes}m`;
}
function liveRuntime(readings,prefix,mode){
  const key=prefix==='bank_'
    ? (mode==='empty'?'bank_time_to_empty_current_load':'bank_time_to_full_current_input')
    : `${prefix}${mode==='empty'?'time_to_empty':'time_to_full'}`;
  const estimate=formatHours(numeric(readings,key));
  if(estimate)return estimate;
  const soc=numeric(readings,`${prefix}${prefix==='bank_'?'soc':'battery_soc'}`);
  if(mode==='full'&&soc!==null&&soc>=99.5)return 'Full';
  const direction=flowState(readings,prefix);
  if(direction==='waiting')return 'Calculating…';
  if(mode==='empty')return direction==='charging'?'Charging now':'Not discharging';
  return direction==='discharging'?'Not charging':'No charge input';
}
function flowState(readings,prefix='bank_'){
  const reported=readings[`${prefix}battery_status`]?.value||readings[`${prefix}status`]?.value||readings[`${prefix}flow_direction`]?.value;
  if(['charging','discharging','idle'].includes(reported))return reported;
  const current=numeric(readings,`${prefix}battery_current`)??numeric(readings,`${prefix}current`);
  if(current===null)return 'waiting';
  return current < -0.05?'charging':current > 0.05?'discharging':'idle';
}
function flowValue(readings,prefix,key){
  const reading=readings[`${prefix}${key}`];
  if(!reading||reading.value===null||reading.value===undefined)return '—';
  const amount=Number(reading.value);
  if(!Number.isFinite(amount))return value(readings,`${prefix}${key}`);
  const direction=flowState(readings,prefix);
  const suffix=key==='battery_current'||key==='current'
    ? (direction==='charging'?'charging':direction==='discharging'?'discharging':'idle')
    : (direction==='charging'?'into battery':direction==='discharging'?'to loads':'idle');
  return `${Math.abs(amount).toFixed(1)} ${reading.unit||''} ${suffix}`.trim();
}
function age(iso){
  if(!iso)return 'Never';
  const seconds=Math.max(0,Math.round((Date.now()-new Date(iso).getTime())/1000));
  if(seconds<2)return 'Just now';
  if(seconds<60)return `${seconds}s ago`;
  if(seconds<3600)return `${Math.floor(seconds/60)}m ago`;
  return new Date(iso).toLocaleString();
}
function duration(seconds){
  if(seconds<60)return `${seconds}s`;
  if(seconds<3600)return `${Math.floor(seconds/60)}m ${seconds%60}s`;
  return `${Math.floor(seconds/3600)}h ${Math.floor((seconds%3600)/60)}m`;
}
function healthCopy(health,data={}){
  const link=data.transport||'CAN';
  return {
    healthy:[`Live ${link} traffic`,'Healthy','healthy'],
    attention:['Active batteries online · balance needs attention','Attention','warning'],
    no_traffic:[`Adapter ready · no valid ${link} replies`,'No traffic','warning'],
    stale:[`${link} traffic stopped`,'Stale','warning'],
    adapter_missing:[`${link} adapter unavailable`,'Adapter missing','error']
  }[health]||['Checking monitor','Starting','warning'];
}
function checksFor(health,data={}){
  if(data.transport==='RS485'&&health==='adapter_missing')return ['Reconnect the USB RS485 cable.','Confirm the FTDI adapter appears under /dev/serial/by-id.','Keep the connection set to Felicity RS485, then restart the app.'];
  if(data.transport==='RS485'&&health==='no_traffic')return ['Confirm the battery master is powered and its Modbus address is configured.','Verify battery pin 5 reaches RS485-B and pin 6 reaches RS485-A.','Swap A/B at the adapter if its A/B convention is opposite.','Keep the link at 9600 baud, 8N1.'];
  if(data.transport==='RS485'&&health==='stale')return ['Check whether the battery restarted.','Inspect the RS485 cable and battery master port.','Review the most recent valid register response below.'];
  if(data.transport==='RS485'&&health==='attention')return ['All active battery addresses are being checked.','Allow the bank time to charge and balance.','Watch the SOC difference and maximum cell spread; investigate if either continues increasing.'];
  if(data.transport==='RS485')return ['USB RS485 adapter is connected.','CRC-valid Modbus replies are arriving from every active battery.','Provisioned standby slots are discovered automatically without slowing the live bank.'];
  if(health==='adapter_missing')return ['Reconnect the CANable USB cable.','Confirm the device appears as /dev/ttyACM0 or gs_usb.','Keep adapter mode set to Auto, then restart the app.'];
  if(health==='no_traffic'&&data.bus_mode==='standalone_ack')return ['Confirm the battery master is powered and its CAN output is enabled.','Keep the CANable 120Ω termination switch ON for the standalone endpoint.','Verify CAN-H and CAN-L reach the correct RJ45 pins.','Confirm the configured bit rate is 500 kbit/s.'];
  if(health==='no_traffic')return ['Confirm inverter and battery master are powered.','Keep the CANable 120Ω termination switch OFF.','Verify CAN-H and CAN-L reach the correct RJ45 pins.','Confirm the configured bit rate is 500 kbit/s.'];
  if(health==='stale')return ['Check whether the inverter or battery master restarted.','Inspect the CAN cable and both monitoring-tap terminals.','Review the most recent frame ID and timestamp below.'];
  return ['USB adapter is connected.','Valid CAN frames are arriving.','Decoded battery values are updating in Home Assistant.'];
}
function packCommunication(data,address){
  const stats=data.communication?.packs?.[String(address)]||{};
  const quality=Number(stats.quality_percent);
  return {
    quality:Number.isFinite(quality)?quality:null,
    misses:Number(stats.consecutive_misses||0),
    lastSeen:data.battery_last_seen?.[String(address)]||null
  };
}
function renderConfidence(readings,data){
  const addresses=data.active_battery_addresses?.length?data.active_battery_addresses:(data.battery_addresses||[1,2,3]);
  const online=addresses.filter(address=>readings[`battery_${address}_online`]?.value==='on');
  const commQuality=Number(data.communication?.quality_percent);
  const quality=Number.isFinite(commQuality)?commQuality:null;
  const seenAges=online.map(address=>packCommunication(data,address).lastSeen).filter(Boolean).map(iso=>Math.max(0,(Date.now()-new Date(iso).getTime())/1000));
  const oldest=seenAges.length?Math.max(...seenAges):null;
  const confidence=readings.bank_monitoring_confidence?.value||'limited';
  const qualityConcern=quality!==null&&quality<95;
  const effectiveConfidence=online.length!==addresses.length?'limited':qualityConcern||confidence==='watch'?'watch':'good';
  const confidenceLabel={good:'GOOD',watch:'WATCH',limited:'LIMITED'}[effectiveConfidence]||'CHECKING';
  $('confidence-badge').textContent=confidenceLabel;
  $('confidence-badge').className=`status-badge ${effectiveConfidence==='good'?'healthy':effectiveConfidence==='limited'?'error':'warning'}`;
  const cards=[
    ['Communication',`${online.length}/${addresses.length} fresh`,quality===null?'Learning five-minute poll quality':`${quality.toFixed(1)}% successful polls · oldest reply ${oldest===null?'unknown':oldest<2?'now':`${Math.round(oldest)}s`}`,'communication'],
    ['Pack agreement',value(readings,'bank_soc_difference'),`${value(readings,'bank_voltage_difference')} voltage difference`,'agreement'],
    ['Cell balance',value(readings,'bank_maximum_cell_spread'),`Largest spread across ${online.length} online packs`,'cells'],
    ['Current sharing',(readings.bank_current_sharing?.value||'learning').replaceAll('_',' '),value(readings,'bank_current_sharing_summary','Waiting for meaningful current'),'sharing']
  ];
  replaceHtml('confidence-grid',cards.map(([label,headline,detail,key])=>`<div class="confidence-item ${key}"><small>${label.toUpperCase()}</small><b>${headline}</b><span>${detail}</span></div>`).join(''));

  const alerts=[];
  if(online.length!==addresses.length)alerts.push(['error','Battery communication',`${addresses.length-online.length} configured pack${addresses.length-online.length===1?' is':'s are'} offline. Do not rely on aggregate bank estimates.`]);
  if(qualityConcern)alerts.push([quality<80?'error':'warning','RS485 poll quality',`${quality.toFixed(1)}% of polls succeeded in the last five minutes. Inspect LINK and RS485 connections if this persists.`]);
  const socDifference=numeric(readings,'bank_soc_difference'),cellSpread=numeric(readings,'bank_maximum_cell_spread');
  if(socDifference>10||cellSpread>50)alerts.push(['warning','Battery balance',`SOC differs by ${socDifference?.toFixed(1)||'—'}% and maximum cell spread is ${cellSpread?.toFixed(0)||'—'} mV. Continue gentle charging and watch the trend.`]);
  else if(socDifference>5||cellSpread>30)alerts.push(['watch','Balance trend',`The bank is usable, but agreement is drifting: ${socDifference?.toFixed(1)||'—'}% SOC difference and ${cellSpread?.toFixed(0)||'—'} mV maximum cell spread.`]);
  const sharing=readings.bank_current_sharing?.value;
  if(sharing==='attention')alerts.push(['warning','Uneven current sharing',value(readings,'bank_current_sharing_summary')]);
  else if(sharing==='monitor')alerts.push(['watch','Current sharing trend',value(readings,'bank_current_sharing_summary')]);
  const tempDifference=numeric(readings,'bank_temperature_difference');
  if(tempDifference>5)alerts.push(['warning','Temperature difference',`Pack temperatures differ by ${tempDifference.toFixed(1)} °C. Check airflow, terminals, and the warmest enclosure.`]);
  const blocked=addresses.filter(address=>readings[`battery_${address}_charge_allowed`]?.value==='off');
  const bankSoc=numeric(readings,'bank_soc');
  if(blocked.length&&bankSoc<98)alerts.push(['error','BMS charging restriction',`Charging is blocked by Battery ${blocked.join(', ')} before the bank is full. Review its cells, temperature, and operating limits.`]);
  else if(blocked.length)alerts.push(['healthy','Normal full-charge taper',`Battery ${blocked.join(', ')} is limiting charge at full SOC. This is expected BMS protection; do not force more current.`]);
  const actionable=alerts.filter(([level])=>level!=='healthy').length;
  $('attention-count').textContent=`${actionable} item${actionable===1?'':'s'}`;
  replaceHtml('alert-list',alerts.length?alerts.map(([level,title,detail])=>`<div class="alert-item ${level}"><i aria-hidden="true"></i><div><b>${title}</b><span>${detail}</span></div></div>`).join(''):'<div class="alert-item healthy"><i aria-hidden="true"></i><div><b>No active battery warnings</b><span>All three packs are communicating and operating within the monitored agreement limits.</span></div></div>');
}

function renderLinkVerification(readings,data){
  const status=readings.bank_parallel_link_status?.value||'learning';
  const verified=readings.bank_parallel_link_verified?.value==='on';
  const addresses=data.active_battery_addresses?.length?data.active_battery_addresses:[1,2,3];
  const responding=Number(readings.bank_parallel_link_responding?.value||0);
  $('link-verification').className=`link-verification ${verified?'verified':status==='degraded'?'degraded':'learning'}`;
  $('link-title').textContent=verified?`Pack link verified · ${responding}/${addresses.length} responding`:status==='degraded'?`Pack link degraded · ${responding}/${addresses.length} responding`:'Verifying B1 ↔ B2 ↔ B3';
  $('link-summary').textContent=value(readings,'bank_parallel_link_summary','Collecting a reply from every configured battery address.');
  replaceHtml('pack-link-nodes',addresses.map((address,index)=>{
    const diagnostics=data.communication?.packs?.[String(address)]||{};
    const active=readings[`battery_${address}_online`]?.value==='on'&&Number(diagnostics.replies||0)>0&&Number(diagnostics.consecutive_misses||0)<3;
    const connector=index<addresses.length-1?`<i class="${verified?'active':''}"></i>`:'';
    return `<span class="${active?'active':''}">B${address}<em>${active?'LIVE':'WAIT'}</em></span>${connector}`;
  }).join(''));
  const canState=readings.bank_can_verification?.value||'not_instrumented';
  $('can-proof-state').textContent=canState==='observed'?'OBSERVED':'NOT INSTRUMENTED';
  $('can-proof-state').className=canState==='observed'?'observed':'';
  $('can-proof-summary').textContent=value(readings,'bank_can_verification_summary','A separate listen-only CAN tap is required to verify LINK pins 7/8.');
}
function renderBattery(readings){
  const addresses=latest?.battery_addresses?.length?latest.battery_addresses:[1,2,3];
  const installed=numeric(readings,'bank_configured_batteries')??addresses.length;
  const online=numeric(readings,'bank_online_batteries')??addresses.filter(address=>readings[`battery_${address}_online`]?.value==='on').length;
  const nominal=numeric(readings,'bank_nominal_energy')??installed*5.12;
  const runtimeReady=latest.bus_active&&(latest.transport!=='RS485'||online===installed)&&!telemetryIssue;
  const runtimeDetail=runtimeReady?'At current net power':'Requires fresh readings from the bank';
  const bankCards=[
    ['Bank SOC',value(readings,'bank_soc'),`${online} of ${installed} batteries online`],
    ['Available energy',value(readings,'bank_remaining_energy'),`of ${nominal.toFixed(2)} kWh installed`],
    ['Time until empty',runtimeReady?liveRuntime(readings,'bank_','empty'):'Unavailable',runtimeDetail],
    ['Time until full',runtimeReady?liveRuntime(readings,'bank_','full'):'Unavailable',runtimeDetail],
    ['SOC difference',value(readings,'bank_soc_difference'),`Across ${online} online batteries`],
    ['Largest cell spread',value(readings,'bank_maximum_cell_spread'),`Across ${online} online batteries`]
  ];
  replaceHtml('bank-summary',bankCards.map(([label,reading,detail])=>`<article class="reading-card"><small>${label.toUpperCase()}</small><h3>${reading}</h3><p>${detail}</p></article>`).join(''));
  const sections=addresses.map(address=>{
    const prefix=`battery_${address}_`, online=readings[`${prefix}online`]?.value==='on';
    const provisioning=readings[`${prefix}provisioning_status`]?.value||'offline', awaiting=provisioning==='awaiting_connection';
    const balance=readings[`${prefix}cell_balance`]?.value||'waiting';
    const statusClass=awaiting?'planned':!online?'':balance==='attention'?'attention':'online';
    const direction=flowState(readings,prefix);
    const directionLabel=awaiting?'AWAITING CONNECTION':direction==='charging'?'CHARGING ↓':direction==='discharging'?'DISCHARGING ↑':direction==='idle'?'IDLE':'WAITING';
    const statusLabel=awaiting?'READY FOR INSTALL':online?(balance==='attention'?'BALANCE ATTENTION':'ONLINE'):'OFFLINE';
    const communication=packCommunication(latest,address);
    const metrics=[['State of charge','battery_soc'],['Voltage','battery_voltage'],['Flow',null],['Current','battery_current'],['Current share','current_share'],['Power','battery_power'],['Time to empty','runtime_empty'],['Time to full','runtime_full'],['Pack temperature','pack_temperature'],['Available energy','remaining_energy'],['Cell spread','cell_voltage_difference'],['5 min link quality','link_quality'],['Last reply','last_reply'],['BMS version','bms_version']];
    const cells=[];
    for(let i=1;i<=16;i++){const cell=readings[`${prefix}cell_${i}_voltage`];if(cell&&cell.value!=='unavailable')cells.push({number:i,...cell});}
    return `<article class="panel battery-pack ${awaiting?'standby-pack':''}"><div class="pack-title"><div class="pack-title-copy"><small class="pack-kicker">FELICITY LPBA48100-OL · ADDRESS ${address}</small><h3>Battery ${address}</h3><span>${awaiting?'Provisioned standby slot · auto-detect enabled':'51.2 V · 100 Ah · 5.12 kWh'}</span></div><span class="pack-status ${statusClass}">${statusLabel}</span></div><div class="pack-flow ${awaiting?'waiting':direction}">${directionLabel}</div><div class="pack-metrics">${metrics.map(([label,key])=>`<div class="pack-metric"><small>${label.toUpperCase()}</small><b>${awaiting?'Waiting for battery':key===null?directionLabel:key==='runtime_empty'?liveRuntime(readings,prefix,'empty'):key==='runtime_full'?liveRuntime(readings,prefix,'full'):key==='link_quality'?communication.quality===null?'Learning':`${communication.quality.toFixed(1)}%`:key==='last_reply'?age(communication.lastSeen):key==='battery_current'||key==='battery_power'?flowValue(readings,prefix,key):value(readings,prefix+key)}</b></div>`).join('')}</div><div class="panel-head cells-panel"><div><p>CELL BALANCE</p><h3>Battery ${address} cell voltages</h3></div><span>${awaiting?'Auto-loads after connection':value(readings,prefix+'cell_voltage_difference','No data')}</span></div><div class="cell-grid">${cells.length?cells.map(cell=>`<div class="cell ${balance==='attention'?'attention':''}"><small>CELL ${cell.number}</small><b>${cell.value} ${cell.unit||'V'}</b></div>`).join(''):`<div class="empty">${awaiting?'This standby slot will activate automatically after its first valid reply.':'Waiting for register 0x132A.'}</div>`}</div></article>`;
  }).join('');
  replaceHtml('battery-pack-sections',sections);
}

function renderPackOverview(readings,data){
  const addresses=data.battery_addresses?.length?data.battery_addresses:[1,2,3];
  replaceHtml('pack-overview-grid',addresses.map(address=>{
    const prefix=`battery_${address}_`, online=readings[`${prefix}online`]?.value==='on', balance=readings[`${prefix}cell_balance`]?.value||'waiting';
    const awaiting=readings[`${prefix}provisioning_status`]?.value==='awaiting_connection';
    const direction=flowState(readings,prefix), directionLabel=awaiting?'AWAITING CONNECTION':direction==='charging'?'CHARGING ↓':direction==='discharging'?'DISCHARGING ↑':direction==='idle'?'IDLE':'WAITING';
    const statusLabel=awaiting?'READY FOR INSTALL':online?(balance==='attention'?'ATTENTION':'ONLINE'):'OFFLINE';
    const communication=packCommunication(data,address);
    return `<article class="pack-overview ${awaiting?'standby-pack':''}"><div class="pack-overview-head"><div><small class="pack-kicker">BATTERY ${address} · ADDRESS ${address}</small><h3>${awaiting?'Prepared':value(readings,prefix+'battery_soc','Waiting')}</h3></div><span class="pack-status ${awaiting?'planned':online?(balance==='attention'?'attention':'online'):''}">${statusLabel}</span></div><div class="pack-flow ${awaiting?'waiting':direction}">${directionLabel}</div><div class="pack-overview-values"><div><small>VOLTAGE</small><b>${awaiting?'—':value(readings,prefix+'battery_voltage')}</b></div><div><small>CURRENT</small><b>${awaiting?'—':flowValue(readings,prefix,'battery_current')}</b></div><div><small>SHARE</small><b>${awaiting?'—':value(readings,prefix+'current_share')}</b></div><div><small>CELLS</small><b>${awaiting?'—':value(readings,prefix+'cell_voltage_difference')}</b></div><div><small>TEMP</small><b>${awaiting?'—':value(readings,prefix+'pack_temperature')}</b></div><div><small>LINK</small><b>${awaiting?'—':communication.quality===null?'Learning':`${communication.quality.toFixed(0)}%`}</b></div></div></article>`;
  }).join(''));
}
function renderRecovery(readings,data){
  const state=readings.recovery_state?.value||'learning_limits';
  const safe=readings.recovery_charge_safe?.value==='on';
  const full=readings.recovery_full_rate_safe?.value==='on';
  const labels={normal:'Normal charging permitted',recovery:'Low-rate recovery required',charge_complete:'Charge complete — BMS tapering',charge_blocked:'Charging blocked for safety',monitoring_unavailable:'Monitoring incomplete',learning_limits:'Learning BMS limits'};
  $('recovery-title').textContent=labels[state]||String(state).replaceAll('_',' ');
  $('recovery-summary').textContent=value(readings,'recovery_summary','Waiting for a complete assessment.');
  $('recovery-action').textContent=value(readings,'recovery_action','Automatic control remains locked.');
  $('recovery-limit').textContent=value(readings,'recovery_recommended_charge_limit');
  $('recovery-badge').textContent=state==='normal'?'READY':state==='charge_complete'?'FULL':state==='charge_blocked'?'BLOCKED':'RECOVERY';
  $('recovery-badge').className=`badge ${state==='normal'||state==='charge_complete'?'neutral':'warning'}`;
  $('recovery-hero').className=`recovery-hero ${state}`;
  $('charge-safe').textContent=state==='charge_complete'?'CHARGE COMPLETE':safe?'CHARGE SAFE':'CHARGE LOCKED';
  $('charge-safe').className=`status-badge ${safe||state==='charge_complete'?'healthy':'error'}`;
  $('full-rate-state').textContent=state==='charge_complete'?'No more charge needed':full?'Full rate permitted':'Full rate locked';
  $('full-rate-detail').textContent=state==='charge_complete'?'Normal full-SOC BMS tapering; do not force current':full?'Permitted within BMS and wiring limits':'Locked until cells and pack SOC are balanced';
  $('weakest-battery').textContent=value(readings,'recovery_weakest_battery');
  $('weakest-cell').textContent=value(readings,'recovery_weakest_cell');
  const control=data.recovery_control||{};
  $('controller-enabled').textContent=control.enabled?'AUTOMATIC':'MONITOR ONLY';
  $('controller-enabled').className=`status-badge ${control.enabled?'healthy':'warning'}`;
  $('generator-switch').textContent=`${control.switch_state||'unknown'} · ${control.switch_entity||'not configured'}`;
  $('generator-voltage').textContent=control.generator_voltage===null||control.generator_voltage===undefined?'Unavailable':`${control.generator_voltage} V`;
  $('controller-action').textContent=control.last_action||'none';
  $('controller-note').textContent=control.error||(!control.enabled?'Automatic actions remain locked until enabled in app configuration.':'Guarded automatic control is active with anti-cycling protection.');
  const addresses=data.battery_addresses?.length?data.battery_addresses:[1,2,3];
  replaceHtml('limit-grid',addresses.map(address=>{
    const p=`battery_${address}_`;
    const awaiting=readings[p+'provisioning_status']?.value==='awaiting_connection', allowed=readings[p+'charge_allowed']?.value==='on';
    return `<article class="panel limit-card ${awaiting?'standby-pack':''}"><div class="panel-head"><div><p>BMS OPERATING ENVELOPE</p><h3>Battery ${address}</h3></div><span class="pack-status ${awaiting?'planned':allowed?'online':'attention'}">${awaiting?'AWAITING INSTALL':allowed?'CHARGE ALLOWED':'CHARGE BLOCKED'}</span></div><div class="limit-values"><div><small>CHARGE CURRENT</small><b>${awaiting?'—':value(readings,p+'charge_current_limit')}</b></div><div><small>CHARGE VOLTAGE</small><b>${awaiting?'—':value(readings,p+'charge_voltage_limit')}</b></div><div><small>DISCHARGE CURRENT</small><b>${awaiting?'—':value(readings,p+'discharge_current_limit')}</b></div><div><small>DISCHARGE VOLTAGE</small><b>${awaiting?'—':value(readings,p+'discharge_voltage_limit')}</b></div></div></article>`;
  }).join(''));
}
function renderFrames(frames){
  replaceHtml('frame-list',frames.length?frames.map(frame=>`<div class="frame-row"><b>${frame.id}</b><code>${frame.data}</code><small>${age(frame.at)}</small></div>`).join(''):'<div class="empty">No frames received yet.</div>');
}
const idNames={'0x311':'Charge and discharge limits','0x312':'Protection and alarm flags','0x313':'Voltage, current, SOC and temperature','0x314':'Capacity, cell spread and cycles','0x315':'Cell voltages 1–4','0x316':'Cell voltages 5–8','0x317':'Cell voltages 9–12','0x318':'Cell voltages 13–16','0x319':'Battery requests and cell extremes','0x320':'Battery manufacturer and versions'};
function renderTraffic(data){
  const rs485=data.transport==='RS485', noun=rs485?'replies':'frames';
  const fps=Number(data.frames_per_second||0), ids=data.traffic_ids||[], frames=data.recent_frames||[];
  $('traffic-rate').textContent=`${fps.toFixed(1)} ${noun}/s`;
  $('traffic-copy').textContent=data.bus_active?`Valid ${data.transport||'CAN'} messages are arriving now.`:`Waiting for valid ${data.transport||'CAN'} traffic.`;
  $('traffic-pulse').classList.toggle('live',data.bus_active);
  $('traffic-badge').textContent=data.bus_active?'LIVE':'WAITING';
  $('traffic-badge').className=`badge ${data.bus_active?'':'warning'}`;
  $('minute-frames').textContent=`${Number(data.frames_last_minute||0).toLocaleString()} ${noun}`;
  $('traffic-meter').style.width=`${Math.min(100,Number(data.frames_last_minute||0)/6)}%`;
  $('id-count').textContent=`${ids.length} ${rs485?'register':'ID'}${ids.length===1?'':'s'}`;
  replaceHtml('traffic-id-grid',ids.length?ids.map(item=>`<div class="traffic-id"><b>${item.id}</b><span>${idNames[item.id]||(rs485?'Felicity Modbus response':'Unmapped CAN message')}</span><small>${Number(item.count).toLocaleString()} received</small></div>`).join(''):`<div class="empty">No ${rs485?'Modbus replies':'CAN identifiers'} received yet.</div>`);
  replaceHtml('traffic-frame-list',frames.length?frames.map(frame=>`<div class="traffic-frame"><b>${frame.id}</b><code>${frame.data}</code><span>${(frame.decoded||[]).map(key=>key.replaceAll('_',' ')).join(', ')||'Raw frame'}</span><small>${age(frame.at)}</small></div>`).join(''):'<div class="empty">No frames received yet.</div>');
}
function renderDeviceLights(data){
  const adapter=Boolean(data.adapter_connected), traffic=Boolean(data.bus_active), rs485=data.transport==='RS485';
  $('led-pwr').classList.toggle('on',adapter);
  $('led-state').classList.toggle('on',traffic);
  $('led-state').classList.toggle('pulse',traffic);
  $('led-work').classList.toggle('on',traffic);
  $('led-work').classList.toggle('pulse',traffic);
  $('led-pwr-state').textContent=adapter?'On':'Off';
  $('device-model').textContent=rs485?'IOCREST FS-422/485':'CANABLE V2.0 PRO';
  $('led-state-label').textContent=rs485?'RXD':'STATE';
  $('led-work-label').textContent=rs485?'TXD':'WORK';
  $('led-state-state').textContent=traffic?(rs485?'Reply':'Connected'):'Idle';
  $('led-work-state').textContent=traffic?(rs485?'Polling':'Receiving'):'Waiting';
  $('device-lights-status').textContent=!adapter?'Adapter not detected — indicator state unavailable':traffic?(rs485?'ACTIVE steady · RXD/TXD pulse with each battery poll':'PWR and STATE steady · WORK pulses with incoming frames'):(rs485?'ACTIVE on · waiting for battery replies':'PWR and STATE active · WORK waiting for CAN traffic');
}
function renderPage(data){
  const readings=data.readings||{};
  if(activePage==='overview'){
    renderLinkVerification(readings,data);
    renderConfidence(readings,data);
    renderPackOverview(readings,data);
    renderDeviceLights(data);
  }else if(activePage==='battery'){
    renderBattery(readings);
  }else if(activePage==='traffic'){
    renderTraffic(data);
  }else if(activePage==='diagnostics'){
    renderFrames(data.recent_frames||[]);
  }else if(activePage==='recovery'){
    renderRecovery(readings,data);
  }
}

function showTelemetryIssue(message){
  const notice=$('telemetry-notice');
  if(telemetryIssue!==message)notice.textContent=message;
  notice.hidden=!message;
  telemetryIssue=message;
}

function render(data){
  latest=data;
  const readings=data.readings||{};
  const displayHealth=data.health==='healthy'&&readings.bank_health?.value==='attention'?'attention':data.health;
  const [title,badge,badgeClass]=healthCopy(displayHealth,data);
  const diagnosis=data.diagnosis;
  $('health-title').textContent=title;
  $('diagnostic-title').textContent=title;
  $('diagnosis').textContent=diagnosis;
  $('diagnostic-finding').textContent=diagnosis;
  $('health-badge').textContent=badge;
  $('health-badge').className=`status-badge ${badgeClass}`;
  $('health-orbit').className=badgeClass;
  const live=data.health==='healthy'||data.health==='attention';
  $('side-light').className=displayHealth==='healthy'?'online':data.health==='adapter_missing'?'error':'';
  $('side-status').textContent=displayHealth==='healthy'?'Live telemetry':badge;
  showTelemetryIssue(live?'':diagnosis||'Battery telemetry is unavailable.');
  $('adapter-summary').textContent=data.adapter_connected?'Connected':'Not ready';
  $('bus-summary').textContent=data.bus_active?'Live':data.frames_received?'Stopped':'No frames';
  $('bitrate-summary').textContent=data.transport==='RS485'?`${Number(data.bitrate||0)} baud`:`${Number(data.bitrate||0)/1000} kbit/s`;
  $('frames-summary').textContent=Number(data.frames_received||0).toLocaleString();
  const installedCount=numeric(readings,'bank_configured_batteries')??3;
  const nominalEnergy=numeric(readings,'bank_nominal_energy')??(installedCount*5.12);
  $('bank-nameplate').textContent=`${installedCount} × FELICITY LPBA48100 · ${nominalEnergy.toFixed(2)} KWH`;
  $('soc').textContent=value(readings,'bank_soc',value(readings,'battery_soc'));
  const soc=numeric(readings,'bank_soc')??numeric(readings,'battery_soc');
  const socLevel=$('soc-level');
  socLevel.hidden=!live||soc===null;
  if(!socLevel.hidden)socLevel.value=soc;
  const onlineCount=numeric(readings,'bank_online_batteries')??0, activeCount=numeric(readings,'bank_configured_batteries')??3, provisionedCount=numeric(readings,'bank_provisioned_batteries')??activeCount;
  const standbyCount=Math.max(0,provisionedCount-activeCount);
  $('battery-state').textContent=`${onlineCount} of ${activeCount} active online${standbyCount?` · ${standbyCount} prepared slot`:''} · ${value(readings,'bank_remaining_energy','calculating')}`;
  const flow=flowState(readings,'bank_');
  const flowPower=numeric(readings,'bank_power')??numeric(readings,'battery_power');
  const flowCurrent=numeric(readings,'bank_current')??numeric(readings,'battery_current');
  const flowCopy={charging:['↓','CHARGING','into batteries'],discharging:['↑','DISCHARGING','supplying loads'],idle:['→','IDLE','no significant flow'],waiting:['·','WAITING','waiting for data']}[flow];
  $('flow-card').className=`metric-card flow-card ${flow}`;
  $('flow-arrow').textContent=flowCopy[0];
  $('flow-state').textContent=flowCopy[1];
  $('power').textContent=flowPower===null?'—':`${Math.abs(flowPower).toFixed(1)} W`;
  $('flow-direction-detail').textContent=flowCopy[2];
  $('voltage').textContent=value(readings,'bank_voltage',value(readings,'battery_voltage'));
  $('current').textContent=flowCurrent===null?'—':`${Math.abs(flowCurrent).toFixed(1)} A`;
  const runtimeReady=live&&(data.transport!=='RS485'||onlineCount===activeCount);
  $('time-to-empty').textContent=runtimeReady?liveRuntime(readings,'bank_','empty'):'Unavailable';
  $('time-to-full').textContent=runtimeReady?liveRuntime(readings,'bank_','full'):'Unavailable';
  const dischargePower=numeric(readings,'bank_discharging_power'),chargePower=numeric(readings,'bank_charging_power');
  const runtimeUnavailable=live?'Waiting for all configured batteries':'Waiting for live battery telemetry';
  $('time-to-empty-detail').textContent=!runtimeReady?runtimeUnavailable:dischargePower>5?`Estimate at ${dischargePower.toFixed(0)} W net load`:'Shown while the bank is discharging';
  $('time-to-full-detail').textContent=!runtimeReady?runtimeUnavailable:chargePower>5?`Estimate at ${chargePower.toFixed(0)} W net input · tapering can extend it`:'Shown while the bank is charging';
  const alarm=readings.alarm_active?.value==='on', protection=readings.protection_active?.value==='on';
  const bankAttention=readings.bank_health?.value==='attention';
  $('safety').textContent=!live?'Unknown':alarm||protection||bankAttention?'Attention':'Normal';
  $('safety-detail').textContent=!live?'Waiting for live battery telemetry':protection?value(readings,'protection_flags'):alarm?value(readings,'alarm_flags'):bankAttention?`${value(readings,'bank_soc_difference')} SOC difference · ${value(readings,'bank_maximum_cell_spread')} max cell spread`:`${onlineCount} active batteries balanced and online`;
  $('battery-badge').textContent=data.bus_active?`${onlineCount} / ${activeCount} ONLINE`:'Waiting';
  $('service-detail').textContent=data.service||'—';
  $('adapter-detail').textContent=data.adapter||'—';
  $('bitrate-detail').textContent=`${Number(data.bitrate||0).toLocaleString()} ${data.transport==='RS485'?'baud':'bit/s'}`;
  $('last-id').textContent=data.last_id||'—';
  $('last-frame').textContent=age(data.last_frame_at);
  $('uptime').textContent=duration(data.uptime_seconds||0);
  $('frame-count').textContent=`${Number(data.frames_received||0).toLocaleString()} total`;
  replaceHtml('check-list',checksFor(displayHealth,data).map((item,index)=>`<div class="check"><i>${index+1}</i><span>${item}</span></div>`).join(''));
  $('last-check').textContent='Status just checked';
  renderPage(data);
}
function refresh(){
  if(refreshInFlight)return refreshInFlight;
  if(refreshTimer){clearTimeout(refreshTimer);refreshTimer=null;}
  refreshInFlight=fetchStatus().finally(()=>{
    refreshInFlight=null;
    if(!document.hidden)refreshTimer=setTimeout(refresh,3000);
  });
  return refreshInFlight;
}
async function fetchStatus(){
  $('refresh').disabled=true;
  const request=new AbortController();
  const timeout=setTimeout(()=>request.abort(),10000);
  try{
    const response=await fetch('api/status',{cache:'no-store',signal:request.signal});
    if(!response.ok)throw new Error(`HTTP ${response.status}`);
    render(await response.json());
  }catch{
    $('side-status').textContent=latest?'Stale telemetry':'Disconnected';
    $('side-light').className='error';
    $('last-check').textContent='Status request failed';
    const message=latest?'Connection lost. Any values still shown are from the last successful check.':'The dashboard cannot reach the Battery Monitor. Use Refresh to try again.';
    showTelemetryIssue(message);
    $('diagnosis').textContent=message;
    $('diagnostic-finding').textContent=message;
    $('soc-level').hidden=true;
    $('time-to-empty').textContent='Unavailable';
    $('time-to-full').textContent='Unavailable';
    $('time-to-empty-detail').textContent='Waiting for live battery telemetry';
    $('time-to-full-detail').textContent='Waiting for live battery telemetry';
    if(activePage==='battery'&&latest)renderBattery(latest.readings||{});
    renderDeviceLights({adapter_connected:false,bus_active:false});
  }finally{
    clearTimeout(timeout);
    $('refresh').disabled=false;
  }
}
$('refresh').addEventListener('click',refresh);
$('chart-refresh').addEventListener('click',()=>{trendsLoadedAt=0;refreshTrends()});
document.querySelectorAll('[data-chart-range]').forEach(button=>button.addEventListener('click',()=>{
  if(selectedChartRange===button.dataset.chartRange)return;
  selectedChartRange=button.dataset.chartRange;
  document.querySelectorAll('[data-chart-range]').forEach(option=>{const active=option===button;option.classList.toggle('active',active);option.setAttribute('aria-pressed',String(active));});
  trendsLoadedAt=0;
  refreshTrends();
}));
$('emergency-stop').addEventListener('click',async()=>{
  if(!confirm('Open the configured generator input switch now? This removes generator AC from the inverter.'))return;
  $('emergency-stop').disabled=true;
  try{
    const response=await fetch('api/recovery/emergency-stop',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    const result=await response.json();
    if(!response.ok||!result.ok)throw new Error(result.error||`HTTP ${response.status}`);
    $('controller-note').textContent='Generator input switch opened by operator request.';
    await refresh();
  }catch(error){$('controller-note').textContent=`Emergency stop failed: ${error.message}`}
  finally{$('emergency-stop').disabled=false;}
});
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden)refresh();
  else if(refreshTimer){
    clearTimeout(refreshTimer);
    refreshTimer=null;
  }
});
showPage('overview');
refresh();
