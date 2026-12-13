/* Date-only helpers shared by the browser forms.
   HTML date inputs display using the visitor's locale but their .value is
   always ISO yyyy-mm-dd. Never re-parse a displayed dd/mm/yyyy string. */
export function isDate(value){
  if(value instanceof Date)return !Number.isNaN(value.getTime());
  if(typeof value!=='string')return false;
  const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if(!m)return false;
  const year=Number(m[1]), month=Number(m[2]), day=Number(m[3]);
  const d=new Date(Date.UTC(year,month-1,day));
  return d.getUTCFullYear()===year&&d.getUTCMonth()===month-1&&d.getUTCDate()===day;
}

export function todayPH(){
  const p=new Intl.DateTimeFormat('en-CA',{
    timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'
  }).formatToParts(new Date()).reduce((a,x)=>(a[x.type]=x.value,a),{});
  return `${p.year}-${p.month}-${p.day}`;
}
