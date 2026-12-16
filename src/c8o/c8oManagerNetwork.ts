import { C8oCore } from "./c8oCore";
import { C8oNetworkStatus } from "./c8oNetworkStatus"

export class C8oManagerNetwork {
    /**
     * First and longest delay before the endpoint is checked again while the browser is online but the endpoint did
     * not answer (NotReachable): the delay doubles after each failed check.
     */
    public static reachableRetryMin = 1000;
    public static reachableRetryMax = 60000;

    private c8o: C8oCore;
    private _status: C8oNetworkStatus;
    private _listen = false;
    private reachableRetryTimer: any = null;
    private reachableRetryDelay = 0;
    private reachableCheck = 0;

    constructor(c8o: C8oCore) {
        this.c8o = c8o;
    }

    /**
     * init NetworkManager
     */
    public async init(){
        this.listen();
        await this.updateReachable();
    }

    /**
     * Set network status, and notify if its had change
     * @params c8oNetworkStatus : C8oNetworkStatus
     */
    public set status(c8oNetworkStatus: C8oNetworkStatus){
        // if the status has not changed do nothing
        //this.c8o.log.warn("through set network status")
        if(this._status == c8oNetworkStatus){
                return;    
        }
        this._status = c8oNetworkStatus;
        this.c8o.subscriber_network.next(c8oNetworkStatus);
        
    }

    /**
     * get network status
     * 
     * @returns C8oNetworkStatus
     */
    public get status(){
        return this._status;
    }


    private async listen() {
        if(this._listen == false){
            this._listen = true;
            window.addEventListener("online", () => {
                this.processOnline();
    
            }, false);
            window.addEventListener("offline", () => {
                this.processOffline();
            }, false);
    
            this.c8o.subscriber_network.subscribe(async (res)=>{
                this.c8o.log._debug("[handleNetworkEvents] Handle a network event: " + res);
                switch(res){
                    case C8oNetworkStatus.Reachable:
                        // check session status              
                        this.c8o.session.doAuthReachable();
                        this.c8o.database.restartReplications("anonymous");
                    break;
                    case C8oNetworkStatus.NotReachable:
                        this.c8o.database.stopReplications(this.c8o.session.user.name);
                        this.c8o.database.stopReplications("anonymous");
                    break;
                    case C8oNetworkStatus.Offline:
                        this.c8o.database.stopReplications(this.c8o.session.user.name);
                        this.c8o.database.stopReplications("anonymous");
                    break;
                }
            });
        }
    }


    private async processOnline(){
        this.reachableRetryDelay = 0;
        await this.updateReachable();
    }

    private async processOffline(){
        this.reachableCheck++;
        this.clearReachableRetry();
        this.status = C8oNetworkStatus.Offline;
    }

    /**
     * Checks the endpoint and sets the status. While the browser is online and the endpoint does not answer (the first
     * request after a reconnection often fails), the check is made again later, so the replications waiting for the
     * network start as soon as the endpoint answers, without waiting for another "online" event.
     */
    private async updateReachable(): Promise<void> {
        const check = ++this.reachableCheck;
        this.clearReachableRetry();
        const reachable = await this.checkReachable();
        if (check != this.reachableCheck) {
            // an "offline" event or a newer check came meanwhile: it decides
            return;
        }
        if (reachable) {
            this.reachableRetryDelay = 0;
            this.status = C8oNetworkStatus.Reachable;
        }
        else if (window.navigator.onLine == true) {
            this.status = C8oNetworkStatus.NotReachable;
            this.scheduleReachableRetry();
        }
        else {
            this.status = C8oNetworkStatus.Offline;
        }
    }

    private scheduleReachableRetry(): void {
        this.reachableRetryDelay = this.reachableRetryDelay > 0
            ? Math.min(this.reachableRetryDelay * 2, C8oManagerNetwork.reachableRetryMax)
            : C8oManagerNetwork.reachableRetryMin;
        this.c8o.log._debug("[C8oManagerNetwork] endpoint not reachable, next check in " + this.reachableRetryDelay + "ms");
        // With zone.js (Angular), the pending timer is armed in the root zone so that it does not keep the application
        // zone busy (an application that never becomes stable, a waitForAsync test that never ends) while the endpoint
        // is down; the check itself runs back in the zone that scheduled it, as the "online" listener does.
        const zones = (globalThis as any).Zone;
        const root = zones != null ? zones.root : null;
        const zone = zones != null ? zones.current : null;
        const check = () => {
            this.reachableRetryTimer = null;
            this.updateReachable();
        };
        const arm = () => setTimeout(() => {
            if (zone != null && zone !== root) {
                zone.run(check);
            }
            else {
                check();
            }
        }, this.reachableRetryDelay);
        this.reachableRetryTimer = root != null ? root.run(arm) : arm();
    }

    private clearReachableRetry(): void {
        if (this.reachableRetryTimer != null) {
            clearTimeout(this.reachableRetryTimer);
            this.reachableRetryTimer = null;
        }
    }

    public async checkReachable(): Promise<boolean> {
        try {
            let r = await this.c8o.c8oLogger.logTest();
            return true;
        }
        catch{
            return false;
        }
    }
}