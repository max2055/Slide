{"members":[<#list alerts as alert>{"id":${(alert.id!0)?c},"startAt":${(alert.startAt!0)?c},"fingerprint":"${(alert.fingerprint!"")?json_string}"}<#sep>,</#list>]}
