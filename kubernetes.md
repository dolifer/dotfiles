# Running Kubernetes locally

## Cluster

OrbStack runs a local single-node cluster: turn on Kubernetes in OrbStack's settings, then

```shell
kubectx orbstack   # switch kubectl to it (kubectx comes from the Brewfile)
kubectl get nodes
```

## Looking at a cluster

The old Kubernetes Dashboard is retired; the Kubernetes project points to [Headlamp](https://headlamp.dev) instead
([announcement](https://kubernetes.io/blog/2026/06/01/dashboard-to-headlamp/)). Desktop apps need nothing
installed in the cluster: they read `~/.kube/config` and work with every context in it.

- **Freelens** is already installed (Brewfile). Open it and pick a context.
- **Headlamp**, if you want the officially recommended one: `brew install --cask headlamp`.
- From the terminal: `kubectl get pods -A`, `kubectl describe pod <name>`, `kubectl logs -f <pod>`.

## A token for a service account

Service accounts no longer get a long-lived token secret (Kubernetes 1.24+). Ask for a short-lived one:

```shell
kubectl -n <namespace> create serviceaccount <name>
kubectl -n <namespace> create token <name> --duration=1h
```

## Expose deployment

This makes the service `my-svc` available on host port 8081 and requests will be proxied to port 8080 of the pod's.

```shell
kubectl expose deployment my-svc --type=LoadBalancer --port 8081 --target-port=8080
```
