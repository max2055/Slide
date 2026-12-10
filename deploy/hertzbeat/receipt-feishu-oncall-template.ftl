<#function formatTime ms>
  <#return ms?number_to_datetime?iso_utc>
</#function>
<#assign hasFiring=false>
<#list alerts as member><#if member.status == "firing"><#assign hasFiring=true></#if></#list>
{"members":[
<#list alerts as alert>
  <#assign recovery=alert.status == "resolved">
  <#assign title=(alert.labels.alertname!"监控异常")>
  <#assign resource=(alert.labels.instancename!alert.labels.instance!"资源")>
  <#assign dimension=(alert.labels.oncall_dimension!"")>
  <#assign message="监控告警 · " + recovery?then(hasFiring?then("部分恢复 · 本项已恢复","已恢复"),"告警中") + "\n" + resource + " · " + title>
  <#if dimension?has_content && dimension != "resource">
    <#assign message=message + " · " + dimension>
  </#if>
  <#assign message=message + "\n开始 " + formatTime(alert.startAt)>
  <#if recovery && (alert.endAt!0) gte alert.startAt>
    <#assign seconds=((alert.endAt - alert.startAt)/1000)?floor>
    <#assign message=message + "\n恢复 " + formatTime(alert.endAt) + " · 持续 " + (seconds/60)?floor?c + " 分 " + (seconds%60)?c + " 秒">
  </#if>
  {"id":${(alert.id!0)?c},"startAt":${(alert.startAt!0)?c},"fingerprint":"${(alert.fingerprint!"")?json_string}","status":"${alert.status?json_string}","message":"${message?json_string}"}<#sep>,</#list>]}
