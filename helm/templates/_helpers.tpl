{{/*
Expand the name of the chart.
*/}}
{{- define "air-friends.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to this (by the DNS naming spec).
If release name contains chart name it will be used as a full name.
*/}}
{{- define "air-friends.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "air-friends.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "air-friends.labels" -}}
helm.sh/chart: {{ include "air-friends.chart" . }}
{{ include "air-friends.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "air-friends.selectorLabels" -}}
app.kubernetes.io/name: {{ include "air-friends.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "air-friends.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "air-friends.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Effective outbound-lint override: the native list rendered as JSON, else a raw
AGENT_OUTBOUND_LINT_CHECKS value from the env map. Empty means "no override".
Both channels set is rejected by secret.yaml so this helper never has to choose.
*/}}
{{- define "air-friends.outboundLintValue" -}}
{{- if .Values.outboundLintChecks -}}
{{- .Values.outboundLintChecks | toJson -}}
{{- else -}}
{{- .Values.env.AGENT_OUTBOUND_LINT_CHECKS | default "" -}}
{{- end -}}
{{- end }}
